#pragma once

// Requires the JSVM and NAPI declarations. A caller must serialize producer
// operations against its env cleanup hook and finalizer before using the handle.
class JsHandles {
 public:
  explicit JsHandles(JSVM_Env env) : env_(env) {
    JSVM_HandleScope scope = nullptr;
    if (OH_JSVM_OpenHandleScope(env_, &scope) == JSVM_OK) scope_ = scope;
  }
  ~JsHandles() { if (scope_) OH_JSVM_CloseHandleScope(env_, scope_); }
  explicit operator bool() const { return scope_ != nullptr; }
  JsHandles(const JsHandles&) = delete;
  JsHandles& operator=(const JsHandles&) = delete;
 private:
  JSVM_Env env_;
  JSVM_HandleScope scope_ = nullptr;
};

// One producer count. A successful one-shot submission releases on the
// producer, not in call_js; an env-null drain must not use a finalized context.
class TsfnProducer {
 public:
  TsfnProducer() = default;
  TsfnProducer(const TsfnProducer&) = delete;
  TsfnProducer& operator=(const TsfnProducer&) = delete;
  void bind(napi_threadsafe_function handle) { handle_ = handle; }
  bool active() const { return handle_ != nullptr; }
  napi_status post(void* data) {
    if (!active()) return napi_closing;
    const auto status = napi_call_threadsafe_function(handle_, data, napi_tsfn_nonblocking);
    // In the OHOS implementation Send() consumes the producer count on closing.
    if (status == napi_closing) invalidate();
    return status;
  }
  void release(napi_threadsafe_function_release_mode mode) {
    const auto held = handle_;
    invalidate();
    if (held) napi_release_threadsafe_function(held, mode);
  }
  void invalidate() { handle_ = nullptr; }
 private:
  napi_threadsafe_function handle_ = nullptr;
};
