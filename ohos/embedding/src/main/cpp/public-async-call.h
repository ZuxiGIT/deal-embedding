#pragma once

#include <chrono>
#include <memory>
#include <mutex>
#include <string>
#include <utility>

// Included after the platform declarations and native-ownership.h.
namespace public_async {

struct AsyncCallContext {
  napi_env env = nullptr;  // originating environment; use only on its callback lane
  napi_deferred deferred = nullptr;  // only the originating environment lane touches this
  std::mutex lifetime;
  TsfnProducer producer;
  void* cleanupHook = nullptr;
  std::string result;
  bool completionReady = false;
  bool failed = false;
  std::string error;
  std::chrono::steady_clock::time_point enqueued;
};
using AsyncOwner = std::shared_ptr<AsyncCallContext>;

class CallbackScope {
 public:
  explicit CallbackScope(napi_env env) : env_(env) {
    napi_handle_scope scope = nullptr;
    if (napi_open_handle_scope(env_, &scope) == napi_ok) scope_ = scope;
  }
  ~CallbackScope() { if (scope_) napi_close_handle_scope(env_, scope_); }
  explicit operator bool() const { return scope_ != nullptr; }
  CallbackScope(const CallbackScope&) = delete;
  CallbackScope& operator=(const CallbackScope&) = delete;
 private:
  napi_env env_;
  napi_handle_scope scope_ = nullptr;
};

// A null text denotes retirement: use the SDK's undefined singleton, not an
// allocation-dependent Error. A failed normal value construction also takes
// this rejection path. No mutex is held here: OHOS settlement can run JS jobs.
inline void settle(AsyncCallContext& ctx, bool reject, const std::string* text = nullptr) {
  if (!ctx.deferred) return;
  napi_value value = nullptr;
  if (text) {
    auto status = napi_create_string_utf8(ctx.env, text->data(), text->size(), &value);
    if (status == napi_ok && value && reject) {
      napi_value error = nullptr;
      status = napi_create_error(ctx.env, nullptr, value, &error);
      value = error;
    }
    if (status != napi_ok) value = nullptr;
  }
  // The local SDK's NAPI_PREAMBLE may refuse a pending exception before it
  // consumes a deferred. Clear both the NAPI and VM exception slots before
  // entering resolve/reject; construction may set one even on a nominal success.
  napi_value exception = nullptr;
  const auto cleared = napi_get_and_clear_last_exception(ctx.env, &exception);
  if (!value || exception) {
    reject = true;
    value = exception;
    if (!value && napi_get_undefined(ctx.env, &value) != napi_ok) value = nullptr;
  }
  if (cleared != napi_ok || !value) {
    // No terminal call was made; preserve ownership for cleanup/finalize.
    OH_LOG_ERROR(LOG_APP, "JSVMHOST could not prepare a public terminal value");
    return;
  }
  // OHOS deletes NativeDeferred before returning the final status, which may
  // report a pending exception raised by a Promise job. Never retry this call.
  const auto deferred = std::exchange(ctx.deferred, nullptr);
  const auto status = reject ? napi_reject_deferred(ctx.env, deferred, value)
                             : napi_resolve_deferred(ctx.env, deferred, value);
  if (status != napi_ok) {
    OH_LOG_ERROR(LOG_APP, "JSVMHOST public terminal completion failed: %{public}d", static_cast<int>(status));
  }
}

inline void retireDeferred(AsyncCallContext& ctx) {
  if (!ctx.deferred) return;
  CallbackScope scope(ctx.env);
  if (scope) settle(ctx, true);
  else OH_LOG_ERROR(LOG_APP, "JSVMHOST could not open a public retirement scope");
}

inline void asyncCleanup(void* data) {
  std::unique_ptr<AsyncOwner> hook(static_cast<AsyncOwner*>(data));
  auto ctx = *hook;
  {
    std::lock_guard<std::mutex> lock(ctx->lifetime);
    ctx->cleanupHook = nullptr;
    ctx->producer.release(napi_tsfn_abort);
  }
  // The SDK runs the hook on the originating lane before destroying the env.
  retireDeferred(*ctx);
}

inline void asyncFinalize(napi_env env, void* data, void*) {
  std::unique_ptr<AsyncOwner> owner(static_cast<AsyncOwner*>(data));
  auto ctx = *owner;
  {
    std::lock_guard<std::mutex> lock(ctx->lifetime);
    ctx->producer.invalidate();
  }
  // Never use the stored env from a null/foreign finalizer. The cleanup hook
  // carries its own reference and can still retire the deferred if needed.
  if (!env || env != ctx->env) return;
  retireDeferred(*ctx);
  if (!ctx->deferred && ctx->cleanupHook && napi_remove_env_cleanup_hook(env, asyncCleanup, ctx->cleanupHook) == napi_ok) {
    delete static_cast<AsyncOwner*>(ctx->cleanupHook);
    ctx->cleanupHook = nullptr;
  }
}

inline void asyncResolveJs(napi_env env, napi_value, void* context, void*) {
  // OHOS can finalize BEFORE draining callbacks with env=null.
  if (!env) return;
  auto ctx = *static_cast<AsyncOwner*>(context);
  if (env != ctx->env || !ctx->deferred) return;
  bool failed;
  std::string text;
  {
    std::lock_guard<std::mutex> lock(ctx->lifetime);
    failed = ctx->failed;
    text = failed ? ctx->error : ctx->result;
  }
  CallbackScope scope(env);
  if (scope) settle(*ctx, failed, &text);
  else OH_LOG_ERROR(LOG_APP, "JSVMHOST could not open a public completion scope");
  std::lock_guard<std::mutex> lock(ctx->lifetime);
  // Also closes ownership after an ambiguous enqueue that did reach call_js.
  // The finalizer/cleanup consumes any deferred still held before teardown.
  ctx->producer.release(napi_tsfn_release);
}

inline bool postAsyncCompletion(const AsyncOwner& ctx) {
  std::lock_guard<std::mutex> lock(ctx->lifetime);
  const auto status = ctx->producer.post(nullptr);
  if (status == napi_ok) { ctx->producer.release(napi_tsfn_release); return true; }
  return status == napi_closing;
}

// Keep creation and all synchronous failure cleanup in the originating NAPI
// call. The caller must not publish the owner until ready is true. A startup
// caller may publish its terminal state and supply a message before settlement.
template<class OnSetupFailure>
inline napi_value createAsyncCall(napi_env env, const AsyncOwner& ctx, bool& ready,
                                 OnSetupFailure onSetupFailure) {
  ready = false;
  ctx->env = env;
  napi_value promise = nullptr;
  const auto createdPromise = napi_create_promise(env, &ctx->deferred, &promise);
  if (createdPromise != napi_ok || !ctx->deferred || !promise) {
    const char* failure = onSetupFailure();
    if (ctx->deferred) {
      const std::string error = failure ? failure : "";
      settle(*ctx, true, failure ? &error : nullptr);
      if (promise) return promise;
    }
    bool pending = false;
    if (napi_is_exception_pending(env, &pending) == napi_ok && !pending) {
      napi_throw_error(env, nullptr, failure ? failure : "Public promise creation failed");
    }
    return nullptr;
  }

  napi_value resourceName = nullptr;
  constexpr char resource[] = "jsvmhost.async";
  if (napi_create_string_utf8(env, resource, sizeof(resource) - 1, &resourceName) == napi_ok && resourceName) {
    auto owner = std::make_unique<AsyncOwner>(ctx);
    auto hook = std::make_unique<AsyncOwner>(ctx);
    napi_threadsafe_function handle = nullptr;
    if (napi_create_threadsafe_function(env, nullptr, nullptr, resourceName, 0, 1,
          owner.get(), asyncFinalize, owner.get(), asyncResolveJs, &handle) == napi_ok && handle) {
      ctx->producer.bind(handle);
      owner.release();
      if (napi_add_env_cleanup_hook(env, asyncCleanup, hook.get()) == napi_ok) {
        ctx->cleanupHook = hook.release();
        ready = true;
        return promise;
      }
    }
  }
  const char* failure = onSetupFailure();
  const std::string error = failure ? failure : "Threadsafe function setup failed";
  settle(*ctx, true, &error);
  ctx->producer.release(napi_tsfn_abort);
  return promise;
}

inline napi_value createAsyncCall(napi_env env, const AsyncOwner& ctx, bool& ready) {
  return createAsyncCall(env, ctx, ready, []() -> const char* { return nullptr; });
}

}  // namespace public_async
