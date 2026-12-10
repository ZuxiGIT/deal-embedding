'use strict';
// Host-side C++ test of the actual narrow startup submission and ownership
// functions. SDK value/Promise crossings are doubles; real JSVM behavior is
// covered separately by the bridge + compiled controller host oracle.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '../../ohos/embedding/src/main/cpp/jsvmhost.cpp'), 'utf8');
function section(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}

test('first native starter owns immutable configured snapshot or unconfigured boot', () => {
  const directory = fs.mkdtempSync('/tmp/opencode/saved-bootstrap-ownership-');
  try {
    const file = path.join(directory, 'test.cpp');
    fs.writeFileSync(file, `
#include <atomic>
#include <cassert>
#include <chrono>
#include <condition_variable>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <algorithm>
#include <utility>
#include <vector>
#include <unistd.h>
using napi_env = void*;
using napi_value = void*;
using napi_callback_info = void*;
enum napi_status { napi_ok };
enum napi_valuetype { napi_undefined, napi_string };
enum { napi_tsfn_abort };
struct Producer { void release(int) {} };
struct AsyncCallContext {
  std::mutex lifetime;
  Producer producer;
  std::chrono::steady_clock::time_point enqueued;
  std::string error;
  bool completionReady = false;
};
using AsyncOwner = std::shared_ptr<AsyncCallContext>;
std::vector<AsyncOwner> calls;
enum class SetupFailure { None, Promise, Tsfn };
SetupFailure setupFailure = SetupFailure::None;
std::function<void()> duringSetup, onSetupRejection;
namespace public_async {
  template<class OnFailure>
  napi_value createAsyncCall(napi_env, const AsyncOwner& c, bool& ready, OnFailure onFailure) {
    calls.push_back(c);
    if (duringSetup) std::exchange(duringSetup, {})();
    const auto failure = std::exchange(setupFailure, SetupFailure::None);
    ready = failure == SetupFailure::None;
    if (!ready) {
      c->error = onFailure();
      if (onSetupRejection) std::exchange(onSetupRejection, {})();
    }
    return failure == SetupFailure::Promise ? nullptr : c.get();
  }
  napi_value createAsyncCall(napi_env env, const AsyncOwner& c, bool& ready) {
    return createAsyncCall(env, c, ready, [] { assert(false); return "Unexpected setup failure"; });
  }
  void settle(AsyncCallContext& c, bool rejected, const std::string* error) {
    assert(rejected); c.error = *error;
  }
}
struct Args { std::u16string value; size_t count = 1; };
napi_status napi_get_cb_info(napi_env, napi_callback_info info, size_t* n, napi_value* values, void*, void*) {
  auto args = static_cast<Args*>(info); *n = args->count; values[0] = &args->value; return napi_ok;
}
napi_status napi_typeof(napi_env, napi_value, napi_valuetype* type) { *type = napi_string; return napi_ok; }
napi_status napi_get_value_string_utf16(napi_env, napi_value value, char16_t* out, size_t cap, size_t* units) {
  auto& text = *static_cast<std::u16string*>(value);
  *units = text.size();
  if (out) { assert(cap > *units); std::copy(text.begin(), text.end(), out); out[*units] = 0; }
  return napi_ok;
}
std::string napiArgString(napi_env, napi_value) { return "saved"; }
using JSVM_Env = void*;
using JSVM_Value = void*;
enum JSVM_Status { JSVM_OK, JSVM_GENERIC_FAILURE, JSVM_INVALID_ARG };
struct JSVM_InitOptions { int unused; };
JSVM_Status initStatus = JSVM_OK;
JSVM_Status OH_JSVM_Init(const JSVM_InitOptions*) { return initStatus; }
#define OH_LOG_INFO(...) ((void)0)
${section('bool initJsvm()', 'std::string jsString(')}
struct JsCapture { std::string seed; std::u16string json; std::string reply; } js;
int OH_JSVM_GetNamedProperty(JSVM_Env, JSVM_Value, const char* name, JSVM_Value* out) {
  assert(std::string(name) == "__configureSavedBootstrap"); *out = &js; return JSVM_OK;
}
int OH_JSVM_CreateStringUtf8(JSVM_Env, const char* bytes, size_t n, JSVM_Value* out) {
  js.seed.assign(bytes, n); *out = &js.seed; return JSVM_OK;
}
int OH_JSVM_CreateStringUtf16(JSVM_Env, const char16_t* units, size_t n, JSVM_Value* out) {
  js.json.assign(units, n); *out = &js.json; return JSVM_OK;
}
int OH_JSVM_CallFunction(JSVM_Env, JSVM_Value, JSVM_Value fn, size_t n, JSVM_Value* args, JSVM_Value* result) {
  assert(fn == &js && n == 2 && args[0] == &js.seed && args[1] == &js.json);
  *result = &js.reply; return JSVM_OK;
}
int OH_JSVM_GetValueStringUtf8(JSVM_Env, JSVM_Value value, char*, size_t, size_t* n) {
  *n = static_cast<std::string*>(value)->size(); return JSVM_OK;
}
std::string jsString(JSVM_Env, JSVM_Value value) { return *static_cast<std::string*>(value); }
${section('struct SavedBootstrap {', 'bool bootHost(')}
std::mutex g_mtx;
std::condition_variable g_cv;
bool g_hostStarted = false, g_hostBooted = false, g_stop = false;
std::string g_bootError;
std::thread g_hostThread;
SavedBootstrap observed;
unsigned starts = 0, queued = 0;
struct VmHost {};
std::unique_ptr<VmHost> g_host;
std::vector<AsyncOwner> g_failedCompletions;
bool failBoot = false;
bool bootHost(VmHost&, SavedBootstrap& saved, std::string& err, std::string& rejection) {
  if (saved.completion && !installSavedBootstrap(nullptr, nullptr, saved.json, rejection)) return false;
  if (failBoot) err = "private controller exception";
  return !failBoot;
}
void retireGenerationRegistration() {}
void rejectAsync(const AsyncOwner& owner, const std::string& error) {
  owner->error = error; owner->completionReady = true;
}
bool postAsyncCompletion(const AsyncOwner& owner) { assert(owner->completionReady); return true; }
struct Command { bool isAsync = false; std::string key, name, argsJson; AsyncOwner ctx; };
std::vector<AsyncOwner> pending;
void enqueueAsync(Command cmd) {
  assert(g_hostStarted && cmd.isAsync); ++queued;
  if (!g_bootError.empty()) rejectAsync(cmd.ctx, g_bootError); else pending.push_back(cmd.ctx);
}
void failQueuedCommands(const std::string& error) {
  for (auto& owner : pending) rejectAsync(owner, error);
  pending.clear();
}
${section('void initializeHost(', 'void hostThreadMain(')}
void hostThreadMain(SavedBootstrap saved) {
  ++starts; observed.completion = saved.completion; observed.inputError = saved.inputError;
  initializeHost(std::move(saved));
}
${section('const char* const HOST_THREAD_UNAVAILABLE', 'std::string napiArgString(')}
${section('void rejectStartupSubmission(', 'napi_value Sync(')}
${section('napi_value Async(', '// ArkTS calls this')}
void join() { g_hostThread.join(); }
void resetFixture() {
  g_hostStarted = g_hostBooted = failBoot = false;
  initStatus = JSVM_OK;
  observed = {}; g_host.reset(); g_bootError.clear(); calls.clear(); pending.clear(); starts = queued = 0;
}
int main() {
  Args input{u"[\\"\\U0001f600\\u96ea\\\\ud800\\"]"};
  auto expected = input.value;
  ConfigureSavedBootstrap(nullptr, &input);
  input.value = u"[]";
  ConfigureSavedBootstrap(nullptr, &input); // too late even before the caller awaits boot
  Async(nullptr, &input);
  ensureHost();
  join();
  assert(starts == 1 && queued == 1 && observed.completion == calls[0]);
  assert(calls[0]->completionReady && calls[0]->error.empty() && g_hostBooted && g_host);
  assert(js.json == expected && observed.inputError == nullptr);
  assert(js.seed.size() == 32 && js.seed.find_first_not_of("0123456789abcdef") == std::string::npos);
  std::string firstSeed = js.seed;
  assert(calls[1]->error.find("ALREADY_INITIALIZED:") == 0);
  resetFixture();
  Async(nullptr, &input);
  ConfigureSavedBootstrap(nullptr, &input);
  join();
  assert(starts == 1 && queued == 1 && !observed.completion);
  assert(calls[1]->error.find("ALREADY_INITIALIZED:") == 0);
  setupFailure = SetupFailure::Tsfn;
  ConfigureSavedBootstrap(nullptr, &input);
  assert(g_host && g_bootError.empty() && calls[2]->error.find("ALREADY_INITIALIZED:") == 0);
  resetFixture();
  ensureHost(); // the same starter used by sync and declaration registration
  ConfigureSavedBootstrap(nullptr, &input);
  join();
  assert(starts == 1 && !observed.completion);
  assert(calls[0]->error.find("ALREADY_INITIALIZED:") == 0);
  resetFixture();
  input.value.resize(MAX_SAVED_BOOTSTRAP_UNITS + 1);
  ConfigureSavedBootstrap(nullptr, &input);
  join();
  assert(starts == 1 && observed.json.empty() && observed.completion == calls[0]);
  assert(std::string(observed.inputError).find("LIMIT:") == 0);
  assert(calls[0]->completionReady && calls[0]->error == observed.inputError);
  assert(g_hostBooted && !g_host);
  input.value = u"[]";
  ConfigureSavedBootstrap(nullptr, &input);
  assert(calls[1]->error.find("ALREADY_INITIALIZED:") == 0);
  assert(starts == 1);
  resetFixture();
  failBoot = true;
  ConfigureSavedBootstrap(nullptr, &input);
  Async(nullptr, &input); // either queued before failure or rejected as a late arrival
  join();
  assert(js.seed != firstSeed && js.json == u"[]");
  assert(starts == 1 && g_hostBooted && !g_host && pending.empty());
  assert(calls[0]->completionReady && calls[0]->error == "HOST_FAILED: Controller initialization failed");
  assert(calls[1]->completionReady && calls[1]->error == calls[0]->error);
  ConfigureSavedBootstrap(nullptr, &input);
  assert(calls[2]->error.find("ALREADY_INITIALIZED:") == 0 && starts == 1);

  for (const auto failure : {SetupFailure::Promise, SetupFailure::Tsfn}) {
    resetFixture();
    setupFailure = failure;
    duringSetup = [] {
      assert(g_hostStarted && !g_hostBooted);
      ensureHost();
      assert(!g_hostThread.joinable());
    };
    onSetupRejection = [&] {
      // Ordinary SDK setup failure may settle and run another JS job before
      // returning. The host mutex must be released and failure already final.
      assert(g_hostStarted && g_hostBooted && !g_host);
      ensureHost();
      Async(nullptr, &input);
      assert(calls.back()->error == g_bootError);
    };
    const auto promise = ConfigureSavedBootstrap(nullptr, &input);
    assert((promise == nullptr) == (failure == SetupFailure::Promise));
    assert(g_bootError == "HOST_FAILED: Saved inventory completion setup failed");
    assert(calls[0]->error == g_bootError && !g_hostThread.joinable() && starts == 0);
    ConfigureSavedBootstrap(nullptr, &input);
    assert(calls.back()->error.find("ALREADY_INITIALIZED:") == 0);
    ensureHost();
    Async(nullptr, &input);
    assert(calls.back()->error == g_bootError && !g_hostThread.joinable() && starts == 0);
  }
  resetFixture();
  initStatus = JSVM_GENERIC_FAILURE; // SDK documents process already initialized
  ConfigureSavedBootstrap(nullptr, &input);
  join();
  assert(g_host && g_bootError.empty() && calls[0]->completionReady && calls[0]->error.empty());
  resetFixture();
  initStatus = JSVM_INVALID_ARG;
  ConfigureSavedBootstrap(nullptr, &input);
  join();
  assert(!g_host && g_hostBooted && calls[0]->completionReady && calls[0]->error.find("HOST_FAILED:") == 0);
}
`);
    const binary = path.join(directory, 'test');
    execFileSync(process.env.CXX || 'c++', ['-std=c++17', '-pthread', file, '-o', binary], { stdio: 'inherit' });
    execFileSync(binary, [], { stdio: 'inherit' });
    // Both sync entry points reserve before blocking; async reserves before
    // enqueue under the same mutex, and configured boot precedes public init.
    assert.match(section('napi_value Sync(', 'napi_value Async('), /ensureHost\(\);\s*if \(!waitForBoot\(\)\)/);
    assert.match(section('napi_value RegisterDeclarations(', 'napi_value StoreCompiled('), /ensureHost\(\);\s*waitForBoot\(\)/);
    assert.match(section('bool bootHost(', '// ---- Host thread'), /installSavedBootstrap[\s\S]+runScriptSource\(env, embedding_native::bootstrap/);
    assert.match(section('void initializeHost(', 'void hostThreadMain('), /if \(saved.inputError\)[\s\S]+if \(!ok\)[\s\S]+failQueuedCommands\(g_bootError\)[\s\S]+rejectAsync\(saved.completion, g_bootError\)/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
