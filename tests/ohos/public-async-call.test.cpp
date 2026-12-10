// Tests the exact production public completion callbacks with SDK doubles.
// The OHOS implementation can consume a deferred even when settlement returns
// napi_pending_exception; it may finalize a TSFN before its env-null drain.
#include <cassert>
#include <cstdint>
#include <string>
#include <vector>
#include <functional>
using napi_env = void*;
using napi_value = void*;
using napi_deferred = void*;
using napi_handle_scope = void*;
using napi_threadsafe_function = void*;
enum napi_status { napi_ok, napi_closing, napi_queue_full, napi_generic_failure, napi_pending_exception };
enum napi_threadsafe_function_call_mode { napi_tsfn_nonblocking };
enum napi_threadsafe_function_release_mode { napi_tsfn_release, napi_tsfn_abort };
using napi_finalize = void(*)(napi_env, void*, void*);
using napi_threadsafe_function_call_js = void(*)(napi_env, napi_value, void*, void*);
using Cleanup = void(*)(void*);
using JSVM_Env = void*;
using JSVM_HandleScope = void*;
enum JSVM_Status { JSVM_OK };
JSVM_Status OH_JSVM_OpenHandleScope(JSVM_Env, JSVM_HandleScope*) { assert(false); return JSVM_OK; }
JSVM_Status OH_JSVM_CloseHandleScope(JSVM_Env, JSVM_HandleScope) { assert(false); return JSVM_OK; }
#define LOG_APP 0
#define OH_LOG_ERROR(...) ((void)0)

struct Fake {
  bool alive = true, pending = false, failPromise = false, partialPromise = false;
  bool failResource = false, failString = false, failError = false, failHook = false, failTsfn = false;
  bool failScope = false, deferred = false, released = false, aborted = false;
  bool ambiguous = false;
  int scopes = 0, posts = 0, releases = 0, resolves = 0, rejects = 0, throws = 0, queued = 0;
  napi_status terminalStatus = napi_ok;
  void* finalizeData = nullptr;
  void* context = nullptr;
  napi_finalize finalize = nullptr;
  napi_threadsafe_function_call_js call = nullptr;
  Cleanup cleanup = nullptr;
  void* hook = nullptr;
  napi_value rejection = nullptr;
  std::function<void()> onSettle;
};
static Fake f;
static napi_env env() { return &f; }
static void valid(napi_env e) { assert(e == env() && f.alive); }
static napi_value v(uintptr_t n) { return reinterpret_cast<void*>(n); }
static void finishEnv() { assert(!f.deferred && f.scopes == 0 && !f.hook); f.alive = false; }
static void cleanup() {
  if (!f.hook) return;
  auto hook = f.hook; f.hook = nullptr;
  f.cleanup(hook);
}
static void finalize(bool live = true) {
  if (!f.finalize) return;
  auto fn = f.finalize; f.finalize = nullptr;
  fn(live ? env() : nullptr, f.finalizeData, nullptr);
}
static void drainNull() {
  while (f.queued > 0) { --f.queued; f.call(nullptr, nullptr, f.context, nullptr); }
}
static void dispatch() { assert(f.queued > 0); --f.queued; f.call(env(), nullptr, f.context, nullptr); }

napi_status napi_create_promise(napi_env e, napi_deferred* d, napi_value* p) {
  valid(e);
  if (f.failPromise) { f.pending = true; return napi_pending_exception; }
  assert(!f.deferred); f.deferred = true; *d = v(1); *p = v(2);
  if (f.partialPromise) { f.pending = true; return napi_pending_exception; }
  return napi_ok;
}
napi_status napi_create_string_utf8(napi_env e, const char* text, size_t len, napi_value* p) {
  valid(e);
  const bool resource = std::string(text, len) == "jsvmhost.async";
  if ((resource && f.failResource) || (!resource && f.failString)) { f.pending = true; return napi_generic_failure; }
  *p = v(3); return napi_ok;
}
napi_status napi_create_error(napi_env e, napi_value, napi_value m, napi_value* p) {
  valid(e); assert(m == v(3));
  if (f.failError) return napi_generic_failure;
  *p = v(4); return napi_ok;
}
napi_status napi_get_and_clear_last_exception(napi_env e, napi_value* p) {
  valid(e); if (f.pending) { *p = v(5); f.pending = false; } return napi_ok;
}
napi_status napi_get_undefined(napi_env e, napi_value* p) { valid(e); *p = v(6); return napi_ok; }
napi_status napi_is_exception_pending(napi_env e, bool* p) { valid(e); *p = f.pending; return napi_ok; }
napi_status napi_throw_error(napi_env e, const char*, const char*) { valid(e); ++f.throws; f.pending = true; return napi_ok; }
napi_status terminal(napi_env e, napi_deferred d, napi_value value, bool reject) {
  valid(e); assert(!f.pending && d == v(1) && value && f.deferred); f.deferred = false;
  if (reject) { ++f.rejects; f.rejection = value; } else ++f.resolves;
  if (f.onSettle) f.onSettle();
  return f.terminalStatus;
}
napi_status napi_resolve_deferred(napi_env e, napi_deferred d, napi_value v) { return terminal(e,d,v,false); }
napi_status napi_reject_deferred(napi_env e, napi_deferred d, napi_value v) { return terminal(e,d,v,true); }
napi_status napi_open_handle_scope(napi_env e, napi_handle_scope* p) {
  valid(e); if (f.failScope) return napi_generic_failure; ++f.scopes; *p = v(7); return napi_ok;
}
napi_status napi_close_handle_scope(napi_env e, napi_handle_scope p) { valid(e); assert(p == v(7) && f.scopes > 0); --f.scopes; return napi_ok; }
napi_status napi_create_threadsafe_function(napi_env e, napi_value, napi_value, napi_value name, size_t, size_t count,
    void* data, napi_finalize fn, void* context, napi_threadsafe_function_call_js call, napi_threadsafe_function* out) {
  valid(e); assert(name && count == 1);
  if (f.failTsfn) return napi_generic_failure;
  f.finalizeData = data; f.finalize = fn; f.context = context; f.call = call; *out = v(8); return napi_ok;
}
napi_status napi_add_env_cleanup_hook(napi_env e, Cleanup fn, void* p) {
  valid(e); assert(p && !f.hook); if (f.failHook) return napi_generic_failure;
  f.cleanup = fn; f.hook = p; return napi_ok;
}
napi_status napi_remove_env_cleanup_hook(napi_env e, Cleanup fn, void* p) {
  valid(e); assert(f.cleanup == fn && f.hook == p); f.hook = nullptr; return napi_ok;
}
napi_status napi_call_threadsafe_function(napi_threadsafe_function h, void*, napi_threadsafe_function_call_mode) {
  assert(h == v(8) && !f.released && f.alive); ++f.posts; ++f.queued;
  return f.ambiguous ? napi_generic_failure : napi_ok;
}
napi_status napi_release_threadsafe_function(napi_threadsafe_function h, napi_threadsafe_function_release_mode mode) {
  assert(h == v(8) && !f.released); f.released = true; f.aborted = mode == napi_tsfn_abort; ++f.releases; return napi_ok;
}
#include "native-ownership.h"
#include "public-async-call.h"
using namespace public_async;

static AsyncOwner create(bool expected = true, bool promiseExpected = true) {
  auto ctx = std::make_shared<AsyncCallContext>();
  bool ready = false;
  const auto promise = createAsyncCall(env(), ctx, ready);
  assert(ready == expected && (promise != nullptr) == promiseExpected);
  ctx->result = "test result"; ctx->completionReady = true;
  return ctx;
}
static void reset() { f = Fake{}; }
int main() {
  // Ordinary delivery, terminal status failure after consumption, no retry.
  for (const auto status : {napi_ok, napi_pending_exception}) {
    reset(); auto ctx = create(); f.terminalStatus = status;
    assert(postAsyncCompletion(ctx)); dispatch(); assert(f.resolves == 1 && !ctx->deferred);
    finalize(); finishEnv(); assert(postAsyncCompletion(ctx) && f.posts == 1 && f.releases == 1);
  }
  // Retire before a terminal post or after a successful post, including
  // finalize-before-env-null-drain. No deferred access once the env expires.
  for (bool posted : {false, true}) {
    reset(); auto ctx = create(); if (posted) assert(postAsyncCompletion(ctx));
    cleanup(); assert(f.rejects == 1 && f.rejection == v(6) && !ctx->deferred);
    finalize(); finishEnv(); drainNull(); assert(postAsyncCompletion(ctx)); assert(f.releases == 1);
  }
  // Finalizer may run first while the environment is valid.
  reset(); { auto ctx = create(); assert(postAsyncCompletion(ctx)); finalize();
    assert(f.rejects == 1 && !ctx->deferred); finishEnv(); drainNull(); }
  // Env-null finalizer cannot touch a deferred, but the separately owned
  // cleanup hook remains valid on the origin lane until it runs.
  reset(); { auto ctx = create(); finalize(false); cleanup(); assert(f.rejects == 1);
    finishEnv(); assert(postAsyncCompletion(ctx)); }
  // Construction of terminal text or Error fails: use the cleared exception
  // or undefined rather than abandon the deferred.
  for (bool string : {false,true}) {
    reset(); auto ctx = create(); ctx->failed = true; ctx->error = "failure";
    f.failString = string; f.failError = !string;
    assert(postAsyncCompletion(ctx)); dispatch(); assert(f.rejects == 1 && f.rejection == v(string ? 5 : 6));
    finalize(); finishEnv();
  }
  // Scope failure at ordinary callback: finalizer retires while env valid.
  reset(); { auto ctx = create(); assert(postAsyncCompletion(ctx)); f.failScope = true; dispatch();
    assert(ctx->deferred); f.failScope = false; finalize(); assert(f.rejects == 1); finishEnv(); }
  // No retry of an ambiguously queued terminal, including two queued copies.
  reset(); { auto ctx = create(); f.ambiguous = true; assert(!postAsyncCompletion(ctx));
    assert(!postAsyncCompletion(ctx)); dispatch(); dispatch(); assert(f.resolves == 1 && f.releases == 1);
    assert(postAsyncCompletion(ctx)); finalize(); finishEnv(); }
  // A synchronous Promise job during settlement may run another callback;
  // the deferred is already disarmed and no lifetime mutex is held.
  reset(); { auto ctx = create(); f.ambiguous = true; assert(!postAsyncCompletion(ctx)); assert(!postAsyncCompletion(ctx));
    f.onSettle = []{dispatch();}; dispatch(); assert(f.resolves == 1); finalize(); finishEnv(); }
  // Promise, partial promise, resource name, TSFN or cleanup-hook creation failure.
  for (int which=0; which<5; ++which) {
    reset(); f.failPromise=which==0; f.partialPromise=which==1; f.failResource=which==2; f.failTsfn=which==3; f.failHook=which==4;
    auto ctx = create(false, which!=0); assert(!ctx->deferred);
    assert(f.rejects == (which==0 ? 0:1)); assert(f.posts == 0);
    finalize(); finishEnv(); assert(f.releases == (which==4 ? 1:0));
  }
  // Reserved startup publishes terminal state before a synchronous rejection
  // can run a job. Full Promise creation failure still notifies the owner.
  for (int which = 0; which < 3; ++which) {
    reset(); f.failPromise = which == 0; f.partialPromise = which == 1; f.failTsfn = which == 2;
    int notified = 0;
    f.onSettle = [&] { assert(notified == 1); };
    auto ctx = std::make_shared<AsyncCallContext>();
    bool ready = true;
    const auto promise = createAsyncCall(env(), ctx, ready, [&] {
      assert(f.rejects == 0); ++notified; return "HOST_FAILED: Startup completion setup failed";
    });
    assert(!ready && !ctx->deferred && notified == 1);
    assert((promise != nullptr) == (which != 0) && f.rejects == (which == 0 ? 0 : 1));
    finalize(); finishEnv();
  }
}
