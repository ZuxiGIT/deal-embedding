#include "napi/native_api.h"
#include "hilog/log.h"
#include "ark_runtime/jsvm.h"
#include "controller_bundle.h"
#include "generation-ledger.h"
#include "native-ownership.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <deque>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>
#include <unistd.h>

#ifndef LOG_DOMAIN
#define LOG_DOMAIN 0x3200
#endif
#ifndef LOG_TAG
#define LOG_TAG "JSVMHOST"
#endif

#include "public-async-call.h"

namespace {

using public_async::AsyncCallContext;
using public_async::AsyncOwner;
using public_async::postAsyncCompletion;

// Host-compat shims: define ES2022 Object.hasOwn / ES2019 Object.fromEntries /
// Array.prototype.flatMap only when the device engine lacks them (API 22 engine
// already provides all three; the guards are zero-cost and defensive).
const char* COMPAT_JS = R"JS(
(function () {
  if (!Object.hasOwn) {
    Object.hasOwn = function (o, k) { return Object.prototype.hasOwnProperty.call(o, k); };
  }
  if (!Object.fromEntries) {
    Object.fromEntries = function (entries) {
      var out = {};
      for (var i = 0; i < entries.length; i++) { out[entries[i][0]] = entries[i][1]; }
      return out;
    };
  }
  if (!Array.prototype.flatMap) {
    Array.prototype.flatMap = function (fn) {
      return this.map(fn).reduce(function (a, b) { return a.concat(b); }, []);
    };
  }
  // JSVM may not supply a console; the bridge does not expose host output.
  if (typeof globalThis.console === "undefined") {
    globalThis.console = { log: function () {}, error: function () {}, warn: function () {}, info: function () {} };
  }
})();
)JS";

// The public bridge drains controller mechanisms and canonical controls. The
// generation lane owns its own tickets and never waits on the pump thread.
const char* BRIDGE_JS = R"JS(
(function () {
  // Host-provisioned per-Session update wait capacity, matching Android's
  // EmbeddingConfig.updateWaits default. The compiled controller validates the
  // configuration and owns admission/settlement; this bridge only carries it.
  const UPDATE_WAITS = 8;
  const sessionOps = new Set(['run', 'next', 'dispatch', 'close']);
  const pendingOps = [];
  const requestConfigs = new Map(), owners = new Map(), requests = new Map();
  const generationEvents = [];
  let sequence = 0;
  // Metadata only, on the existing serialized controller host lane. No handlers,
  // declaration registration, permission or consent is stored or changed here.
  let catalogue = [];
  function codeOf(error) {
    return error && (error.code || (error.$classname === 'Error' && error.name)) || 'GENERATION_FAILED';
  }
  function failure(code, message) { return { code, message }; }
  function config(value) {
    if (!value || Object.keys(value).length !== 3 || !['screen','chat','card'].includes(value.target) ||
        !Number.isFinite(value.clockIntervalMs) || value.clockIntervalMs <= 0 ||
        !Number.isFinite(value.clockToleranceMs) || value.clockToleranceMs < value.clockIntervalMs) {
      throw failure('INVALID_ARGUMENT', 'Expected a target, positive clock interval and tolerance covering the interval');
    }
    return Object.freeze({target:value.target, clockIntervalMs:value.clockIntervalMs, clockToleranceMs:value.clockToleranceMs});
  }
  // Adapt the Android CapabilityBoundary bounds to the existing DEAL nominal
  // decoder and shared WireType validator. Do not derive metadata from handlers
  // or declarations; both lack the full schema and original names.
  function checkedCatalogue(text) {
    const need = (ok, message) => { if (!ok) throw failure('INVALID_ARGUMENT', message); };
    need(typeof text === 'string' && protocolUtf8Bytes(text) <= 32768, 'Catalogue UTF-8 byte bound');
    let contracts;
    try {
      contracts = protocolPlain(publicRuntime.jsonDecode(text, '[@$external/embedding/CapabilityContract]'));
    } catch (_) { throw failure('INVALID_ARGUMENT', 'Expected closed CapabilityContract array'); }
    need(contracts.length <= 32, 'Catalogue module bound');
    const identifiers = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
    // Same declaration-position keywords as Android CapabilityBoundary and DEAL Lexer.
    const keywords = new Set('let const class function async await return if else while for of break continue null true false import export from delete try catch throw as typeof instanceof'.split(' '));
    const description = value => value.length >= 1 && value.length <= 512 && protocolUtf8Bytes(value) > 0;
    const modules = new Set();
    for (const contract of contracts) {
      need(/^host\/[a-z][a-z0-9-]{0,63}$/.test(contract.module) && !modules.has(contract.module), 'Unique host module required');
      modules.add(contract.module);
      need(contract.version === 1 && description(contract.description), 'Contract version/description');
      need(contract.functions.length >= 1 && contract.functions.length <= 32, 'Contract function bound');
      const functions = new Set();
      for (const fn of contract.functions) {
        need(identifiers.test(fn.name) && !keywords.has(fn.name) && !functions.has(fn.name), 'Unique DEAL function name required');
        functions.add(fn.name);
        need(description(fn.description) && fn.parameters.length <= 8, 'Function description/parameter bound');
        const parameters = new Set();
        for (const parameter of fn.parameters) {
          need(identifiers.test(parameter.name) && !parameters.has(parameter.name), 'Unique parameter name required');
          parameters.add(parameter.name);
          protocolCheckWireSchema(parameter.type, 8, 32, 8192);
        }
        protocolCheckWireSchema(fn.result, 8, 32, 8192);
      }
      need(protocolUtf8Bytes(JSON.stringify(contract)) <= 16384, 'Contract UTF-8 byte bound');
    }
    need(protocolUtf8Bytes(JSON.stringify(contracts)) <= 32768, 'Catalogue UTF-8 byte bound');
    return contracts;
  }
  function publishCatalogue(text) {
    const next = checkedCatalogue(text);
    // The compiled transition checks lifetime and replaces its typed array. Only
    // after it succeeds does the refresh mechanism retain the new metadata.
    publicProtocol.acceptCatalogue(next);
    catalogue = next;
    return null;
  }
  function issueRequest(title, intent, contextId, settings) {
    const frozen = config(settings);
    const ref = protocolInvoke('request', [title, intent, contextId]);
    requestConfigs.set(ref.id, frozen);
    return ref;
  }
  function finish(owner, error) {
    if (!owner.live) return;
    // Runs inside the canonical control notification, before either public
    // cancellation or the generation terminal can be observed by ArkTS.
    __generationRetire(owner.id);
    owner.live = false;
    owners.delete(owner.id);
    requests.delete(owner.requestId);
    for (const waiter of owner.pending.values()) waiter.reject(error);
    owner.pending.clear();
    dealCapabilities.deliver([{id:owner.replyId, ok:false, error}]);
  }
  function cancel(requestId) {
    requestConfigs.delete(requestId);
    const owner = requests.get(requestId);
    if (owner) finish(owner, failure('CANCELLED', 'Generation cancelled'));
  }
  // The portable controller still decides whether to notify. Intercept its
  // notification synchronously in OHOS; keep the queued control for starts
  // that are waiting in the same outgoing batch.
  const portable = dealCapabilities;
  globalThis.dealCapabilities = Object.freeze({...portable, notify(module, fn, args) {
    if (module === 'embedding/control' && fn === 'cancel') cancel(args[0]);
    portable.notify(module, fn, args);
  }});
  function start(op) {
    const [requestId, work] = op.args;
    const settings = requestConfigs.get(requestId);
    requestConfigs.delete(requestId);
    const owner = {id:'g' + (++sequence), requestId, replyId:op.id, live:true, next:0, pending:new Map()};
    owners.set(owner.id, owner);
    requests.set(requestId, owner);
    generationEvents.push({kind:'start', owner:owner.id});
    function mechanism(module, fn, args) {
      if (!owner.live) return Promise.reject(failure('CANCELLED', 'Generation retired'));
      return new Promise((resolve, reject) => {
        const ticket = String(++owner.next);
        owner.pending.set(ticket, {resolve, reject});
        generationEvents.push({kind:'dispatch', owner:owner.id, ticket,
          json:JSON.stringify({owner:owner.id,ticket,module,function:fn,args})});
      });
    }
    Promise.resolve().then(() => {
      if (!owner.live) return;
      if (!settings) throw failure('INVALID_ARGUMENT', 'Missing originating generation configuration');
      const run = createOhosGeneration(generationFactories, generationEntry, generationDeclarations, work, settings,
        request => mechanism('embedding/inference', 'dispatch', [request]),
        () => mechanism('embedding/construction-identity', 'issue', []),
        message => finish(owner, failure('UNSUPPORTED_MECHANISM', message)),
        input => mechanism('embedding/fragment-syntax', 'appendViewNodes', [input]));
      return run();
    }).then(result => {
      if (!owner.live) return;
      if (result.candidateId !== '') {
        finish(owner, failure('UNSUPPORTED_MECHANISM', 'OHOS generation cannot admit a checked candidate'));
      } else {
        finish(owner, failure('CANDIDATE_REJECTED', result.diagnostics || 'No candidate was produced'));
      }
    }).catch(error => finish(owner, failure(codeOf(error), error && error.message || 'Generation failed')));
  }
  globalThis.__bridgeTake = function () {
    const batch = JSON.parse(dealCapabilities.take());
    // Canonical cancellation is processed before a queued start or any completion.
    const cancelled = new Set();
    for (const op of batch) if (op.module === 'embedding/control' && op.function === 'cancel' && op.id === 0) {
      cancelled.add(op.args[0]);
      cancel(op.args[0]);
    }
    const syncReplies = [];
    for (const op of batch) {
      if (op.module === 'embedding' && sessionOps.has(op.function) ||
          op.module === 'embedding/control' && op.function === 'published') { pendingOps.push(op); continue; }
      if (op.id === 0) continue;
      if (op.module === 'embedding' && op.function === 'generate') {
        if (cancelled.has(op.args[0])) syncReplies.push({id:op.id,ok:false,error:failure('CANCELLED','Generation cancelled')});
        else start(op);
        continue;
      }
      const m = op.module === 'embedding' && op.function === 'refresh' ? {ok:true,value:catalogue} :
        op.module === 'embedding' ? JSON.parse(__mechanism(op.function, op.args)) :
        {ok:false, code:'UNSUPPORTED_MECHANISM', message:op.module + '/' + op.function};
      if (m.ok) syncReplies.push({id:op.id,ok:true,value:m.value});
      else syncReplies.push({id:op.id,ok:false,error:failure(m.code,m.message)});
      if (op.module === 'embedding' && op.function === 'shutdown') requestConfigs.clear();
    }
    if (syncReplies.length > 0) dealCapabilities.deliver(syncReplies);
    return pendingOps.length ? JSON.stringify(pendingOps.shift()) : '';
  };
  globalThis.__generationTake = function () {
    while (generationEvents.length) {
      const event = generationEvents.shift();
      if (owners.has(event.owner)) return event;
    }
    return null;
  };
  globalThis.__generationDeliver = function (id, ticket, replyJson) {
    const owner = owners.get(id);
    const waiter = owner && owner.pending.get(ticket);
    if (!waiter) return;
    owner.pending.delete(ticket);
    let reply;
    try { reply = JSON.parse(replyJson); } catch (_) { /* classified below */ }
    if (reply && reply.ok === true && Object.hasOwn(reply,'value')) waiter.resolve(reply.value);
    else if (reply && reply.ok === false && reply.error && typeof reply.error.code === 'string' &&
             typeof reply.error.message === 'string') waiter.reject(reply.error);
    else waiter.reject(failure('BAD_RESPONSE', 'Invalid generation mechanism reply'));
  };
  globalThis.__generationUnavailable = function () {
    for (const owner of owners.values()) finish(owner, failure('HOST_UNAVAILABLE', 'Generation registration retired'));
  };
  globalThis.__generationTimeout = function (id) {
    const owner = owners.get(id);
    if (owner) finish(owner, failure('TIMEOUT', 'Generation mechanism deadline exceeded'));
  };
  globalThis.__bridgeDeliver = function (repliesJson) {
    dealCapabilities.deliver(JSON.parse(repliesJson));
    return "";
  };
  globalThis.__bridgeResult = function (key) {
    var r = publicResults.get(key);
    if (r && r.done) {
      publicResults.delete(key);
      if (r.error) return JSON.stringify({ ok: false, code: r.error.code, message: r.error.message });
      return JSON.stringify({ ok: true, value: protocolPlain(r.value) });
    }
    return "";
  };
  globalThis.__doCall = function (key, name, argsJson) {
    if (name === 'cancelGeneration' || name === 'prepareGeneration' || name === 'publishCatalogue') {
      const result = () => {
        if (name === 'publishCatalogue') return publishCatalogue(argsJson);
        const args = JSON.parse(argsJson);
        if (name === 'cancelGeneration') return protocolInvoke('cancel', args);
        const frozen = config(args[4]);
        const context = protocolInvoke('snapshot', [args[0], args[1]]);
        return issueRequest(args[2], args[3], context.id, frozen);
      };
      try { publicResults.set(key, {done:true, value:result()}); }
      catch (error) { publicResults.set(key, {done:true, error:failure(codeOf(error), error.message)}); }
      return '';
    }
    return globalThis.protocolCall(key, name, JSON.parse(argsJson));
  };
  globalThis.__doInvoke = function (name, argsJson) {
    try {
      const args = JSON.parse(argsJson);
      const value = name === 'request' ? issueRequest(...args) : protocolInvoke(name, args);
      return JSON.stringify({ ok: true, value });
    } catch (e) {
      return JSON.stringify({ ok: false, code: e.code || "EMBEDDING_FAILED", message: e.message || "Invocation failed" });
    }
  };
  // Canonical public-protocol initializes application, UI and controller through
  // dealLoad. Select the controller's own graph/cache/runtime, not a merged table
  // that silently overwrites same-path ui modules from independent compilations.
  globalThis.__bootInventory = function (application, controller, entries) {
    var load = globalThis.dealLoad;
    globalThis.dealLoad = function (factories, entry, appModule) {
      if (factories === application && entry === 'controller.js') {
        return load(controller, entries.controller, appModule);
      }
      if (factories === application && entry === 'ui/core.js') entry = entries.ui;
      return load(factories, entry, appModule);
    };
    try { return __bootController(application, entries.application); }
    finally { globalThis.dealLoad = load; }
  };
  // Only the native boot lane can supply these inputs, before bundle evaluation.
  // Shape/bounds are transport checks; nominal conversion and retention remain
  // in protocolInitialize and the compiled controller, exactly as on Android.
  let savedBootstrap;
  globalThis.__configureSavedBootstrap = function (seed, text) {
    let saved;
    try { saved = JSON.parse(text); }
    catch (_) { return 'INVALID_ARGUMENT: Expected saved inventory JSON'; }
    if (!Array.isArray(saved)) return 'INVALID_ARGUMENT: Expected saved inventory array';
    if (saved.length > 256) return 'LIMIT: Saved inventory entry bound';
    const fields = (value, names) => value !== null && typeof value === 'object' &&
      Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
    for (const item of saved) {
      if (!fields(item, ['experience','source']) || !fields(item.experience, ['id','title','origin','attempts']) ||
          !fields(item.source, ['deal','dealui']) ||
          !['id','title','origin'].every(name => typeof item.experience[name] === 'string') ||
          !Number.isFinite(item.experience.attempts) ||
          !['deal','dealui'].every(name => typeof item.source[name] === 'string')) {
        return 'INVALID_ARGUMENT: Expected exact saved inventory records';
      }
    }
    savedBootstrap = {seed, saved};
    delete globalThis.__configureSavedBootstrap;
    return '';
  };
  globalThis.__bootController = function (factories, consumer) {
    // Transitional empty boot for not-yet-migrated Messenger/candidate hosts
    // and host oracles. Remove it when registration awaits configured boot.
    const input = savedBootstrap || {seed:'harness', saved:[]};
    savedBootstrap = undefined;
    delete globalThis.__configureSavedBootstrap;
    globalThis.protocolInitialize(factories, consumer, {
      seed: input.seed,
      waits: UPDATE_WAITS,
      contracts: [],
      health: { incomplete: false, active: false, code: "", lost: 0 },
      capturing: false,
      saved: input.saved
    });
    return "";
  };
})();
)JS";

bool initJsvm() {
  JSVM_InitOptions initOptions = {0};
  JSVM_Status initSt = OH_JSVM_Init(&initOptions);
  OH_LOG_INFO(LOG_APP, "JSVMHOST OH_JSVM_Init status=%{public}d", (int)initSt);
  // OH_JSVM_Init documents GENERIC_FAILURE as already initialized in this process.
  return initSt == JSVM_OK || initSt == JSVM_GENERIC_FAILURE;
}

std::string jsString(JSVM_Env env, JSVM_Value v) {
  if (v == nullptr) return "";
  size_t len = 0;
  if (OH_JSVM_GetValueStringUtf8(env, v, nullptr, 0, &len) != JSVM_OK) return "";
  std::string out(len, '\0');
  if (len > 0) OH_JSVM_GetValueStringUtf8(env, v, &out[0], len + 1, &len);
  return out;
}

int jsInt(JSVM_Env env, JSVM_Value v) {
  if (v == nullptr) return 0;
  int32_t out = 0;
  if (OH_JSVM_GetValueInt32(env, v, &out) != JSVM_OK) return 0;
  return (int)out;
}

std::string pendingException(JSVM_Env env) {
  bool pending = false;
  OH_JSVM_IsExceptionPending(env, &pending);
  if (!pending) return "";
  JSVM_Value exc = nullptr;
  OH_JSVM_GetAndClearLastException(env, &exc);
  std::string s = jsString(env, exc);
  if (!s.empty()) return s;
  JSVM_Value msg = nullptr;
  if (OH_JSVM_GetNamedProperty(env, exc, "message", &msg) == JSVM_OK) return jsString(env, msg);
  return "(exception, non-string)";
}

std::string jsonEscape(const std::string& s) {
  std::string out = "\"";
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) { char buf[8]; std::snprintf(buf, sizeof(buf), "\\u%04x", c); out += buf; }
        else out += (char)c;
    }
  }
  out += "\"";
  return out;
}

// Current compiler/runtime modules are supplied only through validated inventory factories.

// ---- Platform mechanism bridge ----
// Serves non-session mechanism ops (generate/forget/refresh/events/
// artifact/clearObservation/shutdown) synchronously. Session ops (run/next/
// dispatch/close) and the published control notify are routed to the ArkTS
// embedding by the bridge instead.

void retireGenerationRegistration();

struct MechError { std::string code; std::string message; };

extern std::mutex g_mtx;
extern std::map<std::string, std::string> g_compiledModules;
extern std::deque<std::pair<long, std::string>> g_observationEvents;
extern long g_observationSeq;
extern std::condition_variable g_cv;
extern std::deque<std::string> g_replies;
void fireEmbedding(const std::string& opJson);

JSVM_Status runScriptSource(JSVM_Env env, const char* source, std::string* err);

// Host capability declarations (module name -> declaration source) exposed to
// the on-device compiler as externals. Populated at runtime by registerDeclarations() so
// apps can ship their own capability surface as rawfile resources without a
// native rebuild. Accessed only on the host thread.
std::map<std::string, std::string> g_hostDecls;  // Supplied by the consuming app, never baked-in demo ABI.

// Checker storage is outside the bounded generation route.
int g_candidateSeq = 0;
std::map<std::string, std::string> g_compiledByCandidate;
std::map<std::string, std::string> g_candidateSource;

struct NativeMechanisms {
  int candidateSeq = 0;
  std::map<std::string, std::string> compiledByExperience;
  std::map<std::string, std::string> compiledByCandidate;
  std::map<std::string, std::string> candidateSource;

  JSVM_Value arrAt(JSVM_Env env, JSVM_Value arr, uint32_t idx) {
    JSVM_Value v = nullptr;
    if (arr == nullptr) return nullptr;
    OH_JSVM_GetElement(env, arr, idx, &v);
    return v;
  }
  std::string objField(JSVM_Env env, JSVM_Value obj, const char* name) {
    if (obj == nullptr) return "";
    JSVM_Value v = nullptr;
    if (OH_JSVM_GetNamedProperty(env, obj, name, &v) != JSVM_OK || v == nullptr) return "";
    return jsString(env, v);
  }

  std::string dispatch(JSVM_Env env, const std::string& fn, JSVM_Value args) {
    if (fn == "forget") {
      JSVM_Value exp = arrAt(env, args, 0);
      std::string id = objField(env, exp, "id");
      compiledByExperience.erase(id);
      {
        std::lock_guard<std::mutex> lk(g_mtx);
        g_compiledByCandidate.clear();
        g_candidateSource.clear();
        g_compiledModules.erase(id);
      }
      return "null";
    }
    if (fn == "events") {
      std::string cursor = jsString(env, arrAt(env, args, 1));
      int limit = jsInt(env, arrAt(env, args, 2));
      long cursorSeq = 0;
      try { cursorSeq = std::stol(cursor); } catch (...) {}
      if (limit <= 0 || limit > 256) limit = 64;
      std::string events = "[";
      bool incomplete = false;
      long nextCursor = cursorSeq;
      {
        std::lock_guard<std::mutex> lk(g_mtx);
        int count = 0;
        for (const auto& p : g_observationEvents) {
          if (p.first > cursorSeq) {
            if (count >= limit) { incomplete = true; break; }
            if (count > 0) events += ",";
            events += p.second;
            nextCursor = p.first;
            count++;
          }
        }
      }
      events += "]";
      return "{\"events\":" + events + ",\"cursor\":" + jsonEscape(std::to_string(nextCursor)) +
             ",\"incomplete\":" + (incomplete ? "true" : "false") + "}";
    }
    if (fn == "artifact") return "{\"status\":\"unavailable\",\"text\":\"\"}";
    if (fn == "clearObservation") {
      std::lock_guard<std::mutex> lk(g_mtx);
      g_observationEvents.clear();
      return "null";
    }
    if (fn == "shutdown") {
      retireGenerationRegistration();
      std::lock_guard<std::mutex> lk(g_mtx);
      g_observationEvents.clear();
      return "null";
    }
    throw MechError{"EMBEDDING_FAILED", "Unknown native mechanism " + fn};
  }
};

JSVM_Value mechanismCallback(JSVM_Env env, JSVM_CallbackInfo info) {
  size_t argc = 2;
  JSVM_Value argv[2] = {nullptr, nullptr};
  void* data = nullptr;
  OH_JSVM_GetCbInfo(env, info, &argc, argv, nullptr, &data);
  NativeMechanisms* host = static_cast<NativeMechanisms*>(data);
  std::string fn = jsString(env, argv[0]);
  OH_LOG_INFO(LOG_APP, "JSVMHOST mech fn=%{public}s", fn.c_str());
  std::string json;
  try {
    std::string value = host->dispatch(env, fn, argv[1]);
    json = "{\"ok\":true,\"value\":" + value + "}";
  } catch (const MechError& e) {
    json = "{\"ok\":false,\"code\":" + jsonEscape(e.code) + ",\"message\":" + jsonEscape(e.message) + "}";
  }
  JSVM_Value out = nullptr;
  OH_JSVM_CreateStringUtf8(env, json.c_str(), JSVM_AUTO_LENGTH, &out);
  return out;
}

struct VmCtx {
  JSVM_VM vm = nullptr;
  JSVM_Env env = nullptr;
  JSVM_VMScope vmScope = nullptr;
  JSVM_EnvScope envScope = nullptr;
  JSVM_Ref globalRoot = nullptr;  // deleted before closing the environment scope

  ~VmCtx() {
    if (globalRoot != nullptr) OH_JSVM_DeleteReference(env, globalRoot);
    if (envScope != nullptr) OH_JSVM_CloseEnvScope(env, envScope);
    if (env != nullptr) OH_JSVM_DestroyEnv(env);
    if (vmScope != nullptr) OH_JSVM_CloseVMScope(vm, vmScope);
    if (vm != nullptr) OH_JSVM_DestroyVM(vm);
  }
};

JSVM_Status runScriptSource(JSVM_Env env, const char* source, std::string* err) {
  JSVM_Value src = nullptr;
  JSVM_Status st = OH_JSVM_CreateStringUtf8(env, source, JSVM_AUTO_LENGTH, &src);
  if (st != JSVM_OK) {
    if (err) *err = "CreateStringUtf8 status=" + std::to_string((int)st);
    return st;
  }
  JSVM_Script script = nullptr;
  st = OH_JSVM_CompileScript(env, src, nullptr, 0, true, nullptr, &script);
  if (st != JSVM_OK) {
    if (err) *err = "CompileScript status=" + std::to_string((int)st) + " " + pendingException(env);
    return st;
  }
  JSVM_Value ignored = nullptr;
  st = OH_JSVM_RunScript(env, script, &ignored);
  if (st != JSVM_OK) {
    if (err) *err = "RunScript status=" + std::to_string((int)st) + " " + pendingException(env);
    return st;
  }
  return JSVM_OK;
}

bool makeFactory(JSVM_Env env, const char* source, const char* id, JSVM_Value* outFn, std::string* err) {
  std::string wrapped = "(function(require, module, exports, process, console) {\n";
  wrapped += source;
  wrapped += "\n})";
  JSVM_Value src = nullptr;
  JSVM_Status st = OH_JSVM_CreateStringUtf8(env, wrapped.c_str(), JSVM_AUTO_LENGTH, &src);
  if (st != JSVM_OK) { *err = "CreateStringUtf8(factory) status=" + std::to_string((int)st); return false; }
  JSVM_Script script = nullptr;
  st = OH_JSVM_CompileScript(env, src, nullptr, 0, true, nullptr, &script);
  if (st != JSVM_OK) { *err = "CompileScript(" + std::string(id) + ") " + std::to_string((int)st) + " " + pendingException(env); return false; }
  JSVM_Value fn = nullptr;
  st = OH_JSVM_RunScript(env, script, &fn);
  if (st != JSVM_OK) { *err = "RunScript(" + std::string(id) + ") " + std::to_string((int)st) + " " + pendingException(env); return false; }
  *outFn = fn;
  return true;
}

// Registers host capability declarations (a JSON object {moduleName: declSource})
// into g_hostDecls, overriding or extending the baked-in defaults. Called once
// after boot, before the first generation/check, so the app can ship its own
// capability surface as rawfile resources without a native rebuild.
std::string registerDeclarations(JSVM_Env env, const std::string& declsJson) {
  JSVM_Value global = nullptr, jsonVal = nullptr, parseFn = nullptr;
  OH_JSVM_GetGlobal(env, &global);
  OH_JSVM_GetNamedProperty(env, global, "JSON", &jsonVal);
  OH_JSVM_GetNamedProperty(env, jsonVal, "parse", &parseFn);
  JSVM_Value arg = nullptr;
  OH_JSVM_CreateStringUtf8(env, declsJson.c_str(), JSVM_AUTO_LENGTH, &arg);
  JSVM_Value parsed = nullptr;
  if (OH_JSVM_CallFunction(env, jsonVal, parseFn, 1, &arg, &parsed) != JSVM_OK) return "";
  JSVM_Value objCtor = nullptr, keysFn = nullptr;
  OH_JSVM_GetNamedProperty(env, global, "Object", &objCtor);
  OH_JSVM_GetNamedProperty(env, objCtor, "keys", &keysFn);
  JSVM_Value keys = nullptr;
  if (OH_JSVM_CallFunction(env, objCtor, keysFn, 1, &parsed, &keys) != JSVM_OK) return "";
  uint32_t len = 0;
  OH_JSVM_GetArrayLength(env, keys, &len);
  for (uint32_t i = 0; i < len; i++) {
    JSVM_Value key = nullptr;
    OH_JSVM_GetElement(env, keys, i, &key);
    std::string id = jsString(env, key);
    JSVM_Value src = nullptr;
    if (OH_JSVM_GetNamedProperty(env, parsed, id.c_str(), &src) != JSVM_OK) return "";
    g_hostDecls[id] = jsString(env, src);
  }
  return "\"\"";
}

// Invokes globalThis.__doInvoke(name, argsJson) synchronously (sync exports).
std::string invokeSync(JSVM_Env env, JSVM_Value recv, JSVM_Value global,
                       const std::string& name, const std::string& argsJson) {
  JSVM_Value doInvoke = nullptr;
  OH_JSVM_GetNamedProperty(env, global, "__doInvoke", &doInvoke);
  JSVM_Value nameVal = nullptr, argsVal = nullptr;
  OH_JSVM_CreateStringUtf8(env, name.c_str(), JSVM_AUTO_LENGTH, &nameVal);
  OH_JSVM_CreateStringUtf8(env, argsJson.c_str(), JSVM_AUTO_LENGTH, &argsVal);
  JSVM_Value argv[2] = {nameVal, argsVal};
  JSVM_Value result = nullptr;
  JSVM_Status st = OH_JSVM_CallFunction(env, recv, doInvoke, 2, argv, &result);
  if (st != JSVM_OK) return "FAIL invoke(" + name + ") " + pendingException(env);
  return jsString(env, result);
}


struct VmHost {
  NativeMechanisms mechanism;  // destroyed after vm (declared first)
  JSVM_CallbackStruct mechCb;  // JSVM stores the struct pointer, not a copy
  JSVM_CallbackStruct genRetireCb;
  VmCtx vm;
};

// Stack-only values recovered inside a command/pump handle scope.
struct VmLocals {
  JSVM_Value global = nullptr;
  JSVM_Value recv = nullptr;
  bool open(VmHost& host) {
    return OH_JSVM_GetReferenceValue(host.vm.env, host.vm.globalRoot, &global) == JSVM_OK &&
           OH_JSVM_GetUndefined(host.vm.env, &recv) == JSVM_OK;
  }
};

JSVM_Value retireGenerationCallback(JSVM_Env env, JSVM_CallbackInfo info);

// Snapshot by value: never hold an ArkTS value or reference on the JSVM lane.
struct SavedBootstrap {
  AsyncOwner completion;
  std::u16string json;
  const char* inputError = nullptr;
};
// Bound the copied UTF-16 transport before allocation. No UTF-8 transcoding
// between the registry's JSON.stringify and the JSVM JSON.parse.
constexpr size_t MAX_SAVED_BOOTSTRAP_UNITS = 8 * 1024 * 1024;

bool installSavedBootstrap(JSVM_Env env, JSVM_Value global, const std::u16string& json, std::string& err) {
  unsigned char entropy[16];
  if (getentropy(entropy, sizeof(entropy)) != 0) {
    err = "HOST_FAILED: Could not issue controller seed";
    return false;
  }
  char seed[sizeof(entropy) * 2];
  constexpr char hex[] = "0123456789abcdef";
  for (size_t i = 0; i < sizeof(entropy); ++i) {
    seed[i * 2] = hex[entropy[i] >> 4];
    seed[i * 2 + 1] = hex[entropy[i] & 15];
  }
  JSVM_Value configure = nullptr, result = nullptr, args[2] = {nullptr, nullptr};
  if (OH_JSVM_GetNamedProperty(env, global, "__configureSavedBootstrap", &configure) != JSVM_OK ||
      OH_JSVM_CreateStringUtf8(env, seed, sizeof(seed), &args[0]) != JSVM_OK ||
      OH_JSVM_CreateStringUtf16(env, json.data(), json.size(), &args[1]) != JSVM_OK ||
      OH_JSVM_CallFunction(env, global, configure, 2, args, &result) != JSVM_OK) {
    err = "HOST_FAILED: Could not stage saved inventory";
    return false;
  }
  size_t len = 0;
  if (OH_JSVM_GetValueStringUtf8(env, result, nullptr, 0, &len) != JSVM_OK) {
    err = "HOST_FAILED: Saved inventory staging result unavailable";
    return false;
  }
  if (len == 0) return true;
  err = jsString(env, result);  // Only fixed transport messages from BRIDGE_JS.
  return false;
}

bool bootHost(VmHost& host, SavedBootstrap& saved, std::string& err, std::string& rejection) {
  JSVM_Status st = OH_JSVM_CreateVM(nullptr, &host.vm.vm);
  if (st != JSVM_OK) { err = "CreateVM status=" + std::to_string((int)st); return false; }
  st = OH_JSVM_OpenVMScope(host.vm.vm, &host.vm.vmScope);
  if (st != JSVM_OK) { err = "OpenVMScope status=" + std::to_string((int)st); return false; }
  st = OH_JSVM_CreateEnv(host.vm.vm, 0, nullptr, &host.vm.env);
  if (st != JSVM_OK) { err = "CreateEnv status=" + std::to_string((int)st); return false; }
  st = OH_JSVM_OpenEnvScope(host.vm.env, &host.vm.envScope);
  if (st != JSVM_OK) { err = "OpenEnvScope status=" + std::to_string((int)st); return false; }
  JSVM_Env env = host.vm.env;
  JsHandles bootHandles(env);
  if (!bootHandles) { err = "OpenHandleScope(boot)"; return false; }
  JSVM_Value global = nullptr;
  if (OH_JSVM_GetGlobal(env, &global) != JSVM_OK ||
      OH_JSVM_CreateReference(env, global, 1, &host.vm.globalRoot) != JSVM_OK) {
    err = "CreateReference(global)"; return false;
  }

  if (OH_JSVM_SetMicrotaskPolicy(host.vm.vm, JSVM_MICROTASK_EXPLICIT) != JSVM_OK) {
    OH_LOG_WARN(LOG_APP, "JSVMHOST SetMicrotaskPolicy(EXPLICIT) failed (AUTO fallback)");
  }

  if (runScriptSource(env, COMPAT_JS, &err) != JSVM_OK) { err = "compat " + err; return false; }
  if (runScriptSource(env, embedding_native::sandbox, &err) != JSVM_OK) { err = "sandbox " + err; return false; }
  if (runScriptSource(env, embedding_native::declarations, &err) != JSVM_OK) { err = "declarations " + err; return false; }
  if (runScriptSource(env, embedding_native::protocol_host, &err) != JSVM_OK) { err = "protocol-host " + err; return false; }
  if (runScriptSource(env, embedding_native::public_protocol, &err) != JSVM_OK) { err = "public-protocol " + err; return false; }

  JSVM_Value mechFn = nullptr;
  host.mechCb = {mechanismCallback, &host.mechanism};
  if (OH_JSVM_CreateFunction(env, "mechanism", JSVM_AUTO_LENGTH, &host.mechCb, &mechFn) != JSVM_OK) {
    err = "CreateFunction(mechanism)"; return false;
  }
  host.genRetireCb = {retireGenerationCallback, nullptr};
  JSVM_Value retireFn = nullptr;
  if (OH_JSVM_SetNamedProperty(env, global, "__mechanism", mechFn) != JSVM_OK ||
      OH_JSVM_CreateFunction(env, "generationRetire", JSVM_AUTO_LENGTH, &host.genRetireCb, &retireFn) != JSVM_OK ||
      OH_JSVM_SetNamedProperty(env, global, "__generationRetire", retireFn) != JSVM_OK) {
    err = "Install native bridge callbacks"; return false;
  }

  if (runScriptSource(env, BRIDGE_JS, &err) != JSVM_OK) { err = "bridge " + err; return false; }
  if (saved.completion) {
    JsHandles savedHandles(env);
    if (!savedHandles) { err = "OpenHandleScope(saved inventory)"; return false; }
    const bool staged = installSavedBootstrap(env, global, saved.json, rejection);
    std::u16string().swap(saved.json);
    if (!staged) return false;
  }

  if (runScriptSource(env, embedding_native::generation_session, &err) != JSVM_OK) {
    err = "generation-session " + err; return false;
  }
  // Each emitted bundle retains its own graph and runtime. In particular UI
  // module bytes may differ between compilations despite sharing a module path.
  JSVM_Value bundles = nullptr;
  if (OH_JSVM_CreateObject(env, &bundles) != JSVM_OK) { err = "CreateObject(bundles)"; return false; }
  for (const auto& bundle : embedding_native::bundles) {
    JsHandles bundleHandles(env);
    if (!bundleHandles) { err = "OpenHandleScope(bundle)"; return false; }
    JSVM_Value factories = nullptr;
    if (OH_JSVM_CreateObject(env, &factories) != JSVM_OK) { err = "CreateObject(factories)"; return false; }
    for (std::size_t i = 0; i < bundle.count; ++i) {
      const auto& module = bundle.modules[i];
      JsHandles factoryHandles(env);
      if (!factoryHandles) { err = "OpenHandleScope(factory)"; return false; }
      JSVM_Value fn = nullptr;
      if (!makeFactory(env, module.source, module.path, &fn, &err)) {
        err = std::string(bundle.name) + " factory " + err; return false;
      }
      if (OH_JSVM_SetNamedProperty(env, factories, module.path, fn) != JSVM_OK) {
        err = "SetNamedProperty(factory)"; return false;
      }
    }
    if (OH_JSVM_SetNamedProperty(env, bundles, bundle.name, factories) != JSVM_OK) {
      err = "SetNamedProperty(bundle)"; return false;
    }
  }
  if (OH_JSVM_SetNamedProperty(env, global, "__nativeBundles", bundles) != JSVM_OK) {
    err = "SetNamedProperty(bundles)"; return false;
  }
  if (runScriptSource(env, embedding_native::bootstrap, &err) != JSVM_OK) { err = "boot " + err; return false; }
  return true;
}

// ---- Host thread: single owner of the VM ----
//
// One mutex guards all cross-thread state: the command queue (sync tasks),
// pending async calls, the ArkTS reply queue, bootstrap ownership/status and stop flag.

struct SyncTask {
  std::string name;
  std::string argsJson;
  bool done = false;
  std::string out;
};

struct Command {
  bool isAsync = false;
  bool isRegisterDeclarations = false;
  bool isStoreCompiled = false;
  std::shared_ptr<SyncTask> sync;
  std::string key;
  std::string name;
  std::string argsJson;
  std::string storeDeal;
  std::string storeDealui;
  std::string storeCompiled;
  std::shared_ptr<AsyncCallContext> ctx;
};

std::unique_ptr<VmHost> g_host;
std::string g_bootError;
std::mutex g_mtx;
std::condition_variable g_cv;
bool g_hostBooted = false;
bool g_stop = false;
bool g_hostStarted = false;  // startup claimed, even before a worker exists or on failure
std::thread g_hostThread;

std::deque<Command> g_commands;
std::deque<std::string> g_replies;            // full dealCapabilities reply JSONs from ArkTS
std::vector<std::shared_ptr<AsyncCallContext>> g_failedCompletions;
std::map<std::string, std::shared_ptr<AsyncCallContext>> g_pending;  // protocol key -> ctx

GenerationLedger g_generation;

// Experience id -> full compile result JSON (including the fixtureFactories
// bundle), written on the host thread during load and read by GetCompiled.
std::map<std::string, std::string> g_compiledModules;

// Observation event buffer: monotonic sequence -> event JSON, capped at 512.
std::deque<std::pair<long, std::string>> g_observationEvents;
long g_observationSeq = 0;

// Thread-safe function to the ArkTS embedding handler (registered by NAPI).
napi_threadsafe_function g_embeddingTsfn = nullptr;
std::mutex g_embeddingMtx;

void mechCallJs(napi_env env, napi_value js_callback, void* context, void* data) {
  std::string* payload = static_cast<std::string*>(data);
  if (payload == nullptr || js_callback == nullptr) { delete payload; return; }
  napi_value arg = nullptr;
  napi_create_string_utf8(env, payload->c_str(), NAPI_AUTO_LENGTH, &arg);
  napi_value ignored = nullptr;
  napi_call_function(env, nullptr, js_callback, 1, &arg, &ignored);
  delete payload;
}

void fireEmbedding(const std::string& opJson) {
  std::lock_guard<std::mutex> lk(g_embeddingMtx);
  if (g_embeddingTsfn == nullptr) {
    OH_LOG_WARN(LOG_APP, "JSVMHOST no embedding handler; dropping mechanism op %{public}s", opJson.c_str());
    return;
  }
  std::string* payload = new std::string(opJson);
  napi_call_threadsafe_function(g_embeddingTsfn, payload, napi_tsfn_nonblocking);
}

// Use a separate typed ticket lane: a generation response can never be
// mistaken for an unscoped Session reply, even if numeric suffixes coincide.
TsfnProducer g_generationProducer;
napi_env g_generationEnv = nullptr;
bool g_generationRegistered = false;
bool g_generationRetired = false;

struct GenerationTicket { std::string owner, ticket, json; };
// Queue data are integer tokens, not owning pointers. OHOS Send may report
// uv_async_send failure AFTER queue insertion; a late callback must be safe.
std::map<uintptr_t, GenerationTicket> g_generationTickets;
uintptr_t g_generationTicketSeq = 0;

// All registration state under g_embeddingMtx; ledger claim/complete/retire
// take its own mutex. Never hold the registration lock while calling ArkTS.
static void retireRegistration(bool release) {
  g_generationRetired = true;
  g_generationTickets.clear();
  if (release) g_generationProducer.release(napi_tsfn_abort);
  else g_generationProducer.invalidate();
}
void retireGenerationRegistration() {
  std::lock_guard<std::mutex> lock(g_embeddingMtx);
  retireRegistration(true);
}
void generationCleanup(void*) {
  std::lock_guard<std::mutex> lock(g_embeddingMtx);
  g_generationEnv = nullptr;
  retireRegistration(true);
}
void generationFinalize(napi_env env, void*, void*) {
  std::lock_guard<std::mutex> lock(g_embeddingMtx);
  if (env && g_generationEnv == env) {
    napi_remove_env_cleanup_hook(env, generationCleanup, &g_generationProducer);
  }
  g_generationEnv = nullptr;
  retireRegistration(false);
}

JSVM_Value retireGenerationCallback(JSVM_Env env, JSVM_CallbackInfo info) {
  size_t argc = 1;
  JSVM_Value arg = nullptr;
  OH_JSVM_GetCbInfo(env, info, &argc, &arg, nullptr, nullptr);
  const std::string owner = jsString(env, arg);
  std::lock_guard<std::mutex> lock(g_embeddingMtx);
  const auto timing = g_generation.retire(owner, GenerationLedger::Clock::now());
  for (auto it = g_generationTickets.begin(); it != g_generationTickets.end();) {
    if (it->second.owner == owner) it = g_generationTickets.erase(it); else ++it;
  }
  OH_LOG_INFO(LOG_APP, "JSVMHOST generation owner=%{public}s totalMs=%{public}lld dispatchMs=%{public}lld",
      owner.c_str(), timing.totalMs, timing.dispatchMs);
  JSVM_Value out = nullptr;
  OH_JSVM_GetUndefined(env, &out);
  return out;
}

void generationCallJs(napi_env env, napi_value callback, void*, void* data) {
  GenerationTicket op;
  {
    std::lock_guard<std::mutex> lock(g_embeddingMtx);
    if (!env || !callback) { retireRegistration(false); return; }
    auto held = g_generationTickets.find(reinterpret_cast<uintptr_t>(data));
    if (held == g_generationTickets.end() || g_generationRetired || env != g_generationEnv) return;
    op = std::move(held->second);
    g_generationTickets.erase(held);
  }
  napi_value args[3] = {nullptr, nullptr, nullptr}, ignored = nullptr, recv = nullptr;
  napi_status status = napi_create_string_utf8(env, op.owner.c_str(), op.owner.size(), &args[0]);
  if (status == napi_ok) status = napi_create_string_utf8(env, op.ticket.c_str(), op.ticket.size(), &args[1]);
  if (status == napi_ok) status = napi_create_string_utf8(env, op.json.c_str(), op.json.size(), &args[2]);
  if (status == napi_ok) status = napi_get_undefined(env, &recv);
  {
    std::lock_guard<std::mutex> lock(g_embeddingMtx);
    if (g_generationRetired || env != g_generationEnv ||
        !g_generation.claim(op.owner, op.ticket, GenerationLedger::Clock::now())) return;
  }
  if (status == napi_ok) status = napi_call_function(env, recv, callback, 3, args, &ignored);
  if (status != napi_ok) {
    if (status == napi_pending_exception) napi_get_and_clear_last_exception(env, &ignored);
    g_generation.complete(op.owner, op.ticket,
        R"({"ok":false,"error":{"code":"HOST_FAILED","message":"Generation handler failed"}})",
        GenerationLedger::Clock::now());
  }
}

static bool fireGeneration(const std::string& owner, const std::string& ticket, const std::string& json) {
  std::lock_guard<std::mutex> lock(g_embeddingMtx);
  if (!g_generationProducer.active() || g_generationRetired) return false;
  const uintptr_t id = ++g_generationTicketSeq;
  g_generationTickets.emplace(id, GenerationTicket{owner, ticket, json});
  const auto status = g_generationProducer.post(reinterpret_cast<void*>(id));
  if (status == napi_ok) return true;
  g_generationTickets.erase(id);
  if (status == napi_closing) retireRegistration(false);
  return false;
}

static JSVM_Value generationString(JSVM_Env env, const std::string& value) {
  JSVM_Value out = nullptr;
  OH_JSVM_CreateStringUtf8(env, value.c_str(), value.size(), &out);
  return out;
}

static bool generationCall(VmHost& host, const VmLocals& js, const char* name, size_t count, JSVM_Value* args, JSVM_Value* out) {
  JSVM_Value fn = nullptr;
  JSVM_Env env = host.vm.env;
  if (OH_JSVM_GetNamedProperty(env, js.global, name, &fn) == JSVM_OK &&
      OH_JSVM_CallFunction(env, js.recv, fn, count, args, out) == JSVM_OK) return true;
  pendingException(env);  // Clear a failed native crossing without logging request data.
  OH_LOG_ERROR(LOG_APP, "JSVMHOST generation bridge failed at %{public}s", name);
  return false;
}

static bool deliverGeneration(VmHost& host, const VmLocals& js, const GenerationLedger::Reply& reply) {
  JSVM_Env env = host.vm.env;
  JsHandles scope(env);
  if (!scope) return false;
  JSVM_Value args[] = {generationString(env, reply.owner), generationString(env, reply.ticket),
                       generationString(env, reply.json)};
  JSVM_Value ignored = nullptr;
  return generationCall(host, js, "__generationDeliver", 3, args, &ignored);
}

static bool pumpGenerations(VmHost& host, const VmLocals& js) {
  using Clock = GenerationLedger::Clock;
  JSVM_Env env = host.vm.env;
  // Control and retirement are drained before native completions. A reply
  // already queued by ArkTS is still discarded when its owner retires here.
  for (;;) {
    JsHandles scope(env);
    if (!scope) return false;
    JSVM_Value event = nullptr;
    if (!generationCall(host, js, "__generationTake", 0, nullptr, &event)) return false;
    JSVM_Value null = nullptr;
    bool empty = false;
    OH_JSVM_GetNull(env, &null);
    if (OH_JSVM_StrictEquals(env, event, null, &empty) != JSVM_OK) return false;
    if (empty) break;
    auto field = [&](const char* key) {
      JSVM_Value value = nullptr;
      OH_JSVM_GetNamedProperty(env, event, key, &value);
      return jsString(env, value);
    };
    const std::string kind = field("kind"), owner = field("owner");
    if (kind == "start") {
      g_generation.start(owner, Clock::now());
    } else if (kind == "dispatch") {
      const std::string ticket = field("ticket");
      if (!g_generation.enqueue(owner, ticket)) continue;
      if (!fireGeneration(owner, ticket, field("json"))) {
        g_generation.drop(owner, ticket);
        if (!deliverGeneration(host, js, {owner, ticket,
            R"({"ok":false,"error":{"code":"HOST_UNAVAILABLE","message":"Generation handler unavailable"}})"})) return false;
      }
    }
  }
  bool retired;
  { std::lock_guard<std::mutex> lock(g_embeddingMtx); retired = g_generationRetired; }
  JSVM_Value ignored = nullptr;
  if (retired && !generationCall(host, js, "__generationUnavailable", 0, nullptr, &ignored)) return false;
  for (const auto& owner : g_generation.expired(Clock::now())) {
    JsHandles scope(env);
    if (!scope) return false;
    JSVM_Value arg = generationString(env, owner), ignored = nullptr;
    if (!generationCall(host, js, "__generationTimeout", 1, &arg, &ignored)) return false;
  }
  std::vector<GenerationLedger::Reply> ready;
  {
    std::lock_guard<std::mutex> lock(g_embeddingMtx);
    if (!g_generationRetired) ready = g_generation.drain(Clock::now());
  }
  for (const auto& reply : ready) if (!deliverGeneration(host, js, reply)) return false;
  return OH_JSVM_PerformMicrotaskCheckpoint(host.vm.vm) == JSVM_OK;
}

// Runs one nonblocking pump pass for native operations and async completions.
bool pumpTick(VmHost& host) {
  JSVM_Env env = host.vm.env;
  JsHandles scope(env);
  VmLocals js;
  if (!scope || !js.open(host)) return false;
  JSVM_VM vm = host.vm.vm;

  if (OH_JSVM_PerformMicrotaskCheckpoint(vm) != JSVM_OK) return false;

  // 1. Take one native mechanism op (generate ops are deferred).
  JSVM_Value takeFn = nullptr;
  OH_JSVM_GetNamedProperty(env, js.global, "__bridgeTake", &takeFn);
  JSVM_Value takeOut = nullptr;
  if (OH_JSVM_CallFunction(env, js.recv, takeFn, 0, nullptr, &takeOut) == JSVM_OK) {
    std::string opJson = jsString(env, takeOut);
    if (!opJson.empty() && opJson != "[]") fireEmbedding(opJson);
  } else {
    pendingException(env);
    return false;
  }
  if (OH_JSVM_PerformMicrotaskCheckpoint(vm) != JSVM_OK) return false;

  if (!pumpGenerations(host, js)) return false;
  std::vector<std::string> replies;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    while (!g_replies.empty()) { replies.push_back(g_replies.front()); g_replies.pop_front(); }
  }

  if (!replies.empty()) {
    std::string array = "[";
    for (size_t i = 0; i < replies.size(); i++) {
      if (i) array += ",";
      array += replies[i];
    }
    array += "]";
    JSVM_Value deliverFn = nullptr;
    OH_JSVM_GetNamedProperty(env, js.global, "__bridgeDeliver", &deliverFn);
    JSVM_Value arg = nullptr;
    OH_JSVM_CreateStringUtf8(env, array.c_str(), JSVM_AUTO_LENGTH, &arg);
    JSVM_Value ignored = nullptr;
    if (OH_JSVM_CallFunction(env, js.recv, deliverFn, 1, &arg, &ignored) != JSVM_OK) {
      pendingException(env);
      return false;
    }
    if (OH_JSVM_PerformMicrotaskCheckpoint(vm) != JSVM_OK) return false;
  }

  // 5. Complete any finished async calls.
  JSVM_Value resultFn = nullptr;
  OH_JSVM_GetNamedProperty(env, js.global, "__bridgeResult", &resultFn);
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    for (auto it = g_pending.begin(); it != g_pending.end();) {
      auto ctx = it->second;
      if (!ctx->completionReady) {
        JsHandles resultScope(env);
        if (!resultScope) return false;
        JSVM_Value keyVal = nullptr, r = nullptr;
        if (OH_JSVM_CreateStringUtf8(env, it->first.c_str(), JSVM_AUTO_LENGTH, &keyVal) != JSVM_OK ||
            OH_JSVM_CallFunction(env, js.recv, resultFn, 1, &keyVal, &r) != JSVM_OK) {
          pendingException(env); return false;
        }
        std::string result = jsString(env, r);
        if (!result.empty()) {
          ctx->result = std::move(result);
          ctx->completionReady = true;
        } else if (std::chrono::steady_clock::now() - ctx->enqueued > std::chrono::minutes(40)) {
          ctx->failed = true;
          ctx->error = "generation timed out (native watchdog)";
          ctx->completionReady = true;
        }
      }
      if (ctx->completionReady && postAsyncCompletion(ctx)) it = g_pending.erase(it); else ++it;
    }
    for (auto it = g_failedCompletions.begin(); it != g_failedCompletions.end();) {
      if (postAsyncCompletion(*it)) it = g_failedCompletions.erase(it); else ++it;
    }
  }
  return true;
}

// Checkpoints contain transport metadata only, never titles/configs/chat bodies.
void setupCheckpoint(const char* phase, const Command& cmd, size_t depth) {
  if (cmd.name != "prepareGeneration") return;
  const auto now = std::chrono::steady_clock::now();
  const auto monoMs = std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count();
  const auto queueMs = std::chrono::duration_cast<std::chrono::milliseconds>(now - cmd.ctx->enqueued).count();
  OH_LOG_INFO(LOG_APP, "JSVMHOST setup phase=%{public}s key=%{public}s monoMs=%{public}lld queueMs=%{public}lld depth=%{public}zu",
      phase, cmd.key.c_str(), static_cast<long long>(monoMs), static_cast<long long>(queueMs), depth);
}

void rejectAsync(const AsyncOwner& ctx, const std::string& error) {
  if (!ctx->completionReady) {
    ctx->failed = true;
    ctx->error = error;
    ctx->completionReady = true;
  }
  if (!postAsyncCompletion(ctx)) {
    // Native posting failure is not a successful settlement. Keep the owner
    // for the host pump to retry rather than release an unresolved deferred.
    g_failedCompletions.push_back(ctx);
  }
}

// Called with g_mtx held. Own the copied strings and TSFN until worker completion;
// submission never waits for boot, the command, or a mechanism reply.
void enqueueAsync(Command cmd) {
  if (!g_bootError.empty() || g_stop) {
    rejectAsync(cmd.ctx, g_stop ? "Host stopped" : g_bootError);
    return;
  }
  g_commands.push_back(std::move(cmd));
  setupCheckpoint("enqueue", g_commands.back(), g_commands.size());
  g_cv.notify_all();
}

// Boot failure is terminal: settle calls already queued as well as late arrivals.
// Called under the same mutex used by enqueueAsync, closing the submission race.
void failQueuedCommands(const std::string& error) {
  while (!g_commands.empty()) {
    Command cmd = std::move(g_commands.front());
    g_commands.pop_front();
    if (cmd.isAsync) rejectAsync(cmd.ctx, error);
    else if (cmd.sync) {
      cmd.sync->out = "FAIL boot " + error;
      cmd.sync->done = true;
    }
  }
}

void initializeHost(SavedBootstrap saved) {
  std::string err, rejection;
  bool ok = false;
  if (saved.inputError) {
    rejection = saved.inputError;
  } else {
    try {
      if (initJsvm()) {
        g_host = std::make_unique<VmHost>();
        ok = bootHost(*g_host, saved, err, rejection);
      } else {
        err = "JSVM initialization failed";
      }
    } catch (...) {
      err = "Native host boot failed";
    }
  }
  std::u16string().swap(saved.json);
  if (!ok) {
    retireGenerationRegistration();
    g_host.reset();
  }
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    if (!ok) {
      // Do not surface exceptions containing private source/metadata. Only the
      // bridge's fixed validation strings cross the configured boot boundary.
      if (saved.completion) {
        g_bootError = rejection.empty() ? "HOST_FAILED: Controller initialization failed" : rejection;
      } else {
        g_bootError = err.empty() ? "Host boot failed" : err;
      }
      failQueuedCommands(g_bootError);
    }
    if (saved.completion) {
      if (!ok) rejectAsync(saved.completion, g_bootError);
      else {
        saved.completion->completionReady = true;
        if (!postAsyncCompletion(saved.completion)) g_failedCompletions.push_back(saved.completion);
      }
      saved.completion.reset();
    }
    g_hostBooted = true;
    g_cv.notify_all();
  }
}

void hostThreadMain(SavedBootstrap saved) {
  initializeHost(std::move(saved));
  for (;;) {
    Command cmd;
    bool hasCmd = false;
    {
      std::unique_lock<std::mutex> lk(g_mtx);
      // A failed VM cannot process commands, but already-owned async terminal
      // envelopes still need nonblocking posting until accepted or env closes.
      if (!g_host) {
        for (auto it = g_failedCompletions.begin(); it != g_failedCompletions.end();) {
          if (postAsyncCompletion(*it)) it = g_failedCompletions.erase(it); else ++it;
        }
        g_cv.wait_for(lk, std::chrono::milliseconds(10));
        continue;
      }
      g_cv.wait_for(lk, std::chrono::milliseconds(10), [&] {
        return g_stop || !g_commands.empty() || !g_replies.empty();
      });
      if (g_stop && g_commands.empty() && g_replies.empty()) break;
      if (!g_commands.empty()) {
        cmd = std::move(g_commands.front());
        g_commands.pop_front();
        hasCmd = true;
        if (cmd.isAsync) setupCheckpoint("dequeue", cmd, g_commands.size());
      }
    }

    if (hasCmd) {
      JsHandles scope(g_host->vm.env);
      VmLocals js;
      if (!scope || !js.open(*g_host)) {
        std::lock_guard<std::mutex> lk(g_mtx);
        if (cmd.isAsync) rejectAsync(cmd.ctx, "Native command handle scope unavailable");
        else { cmd.sync->out = "FAIL native command handle scope unavailable"; cmd.sync->done = true; g_cv.notify_all(); }
      } else if (cmd.isAsync) {
        // Issue protocolCall(key, name, argsJson), register pending.
        setupCheckpoint("entry", cmd, 0);
        JSVM_Env env = g_host->vm.env;
        JSVM_Value doCall = nullptr;
        OH_JSVM_GetNamedProperty(env, js.global, "__doCall", &doCall);
        JSVM_Value keyVal = nullptr, nameVal = nullptr, argsVal = nullptr;
        OH_JSVM_CreateStringUtf8(env, cmd.key.c_str(), JSVM_AUTO_LENGTH, &keyVal);
        OH_JSVM_CreateStringUtf8(env, cmd.name.c_str(), JSVM_AUTO_LENGTH, &nameVal);
        OH_JSVM_CreateStringUtf8(env, cmd.argsJson.c_str(), JSVM_AUTO_LENGTH, &argsVal);
        JSVM_Value argv[3] = {keyVal, nameVal, argsVal};
        JSVM_Value ignored = nullptr;
        const JSVM_Status callStatus = OH_JSVM_CallFunction(env, js.recv, doCall, 3, argv, &ignored);
        setupCheckpoint("exit", cmd, 0);
        if (callStatus != JSVM_OK) {
          std::lock_guard<std::mutex> lk(g_mtx);
          rejectAsync(cmd.ctx, "call(" + cmd.name + ") " + pendingException(env));
        } else {
          std::lock_guard<std::mutex> lk(g_mtx);
          g_pending[cmd.key] = cmd.ctx;
        }
        OH_JSVM_PerformMicrotaskCheckpoint(g_host->vm.vm);

      } else if (cmd.isRegisterDeclarations) {
        cmd.sync->out = registerDeclarations(g_host->vm.env, cmd.sync->argsJson);
        std::lock_guard<std::mutex> lk(g_mtx);
        cmd.sync->done = true;
        g_cv.notify_all();
      } else if (cmd.isStoreCompiled) {
        std::string candidateId = "cand-" + std::to_string(++g_host->mechanism.candidateSeq);
        g_host->mechanism.compiledByCandidate[candidateId] = cmd.storeCompiled;
        g_host->mechanism.candidateSource[candidateId] = "{\"deal\":" + jsonEscape(cmd.storeDeal) + ",\"dealui\":" + jsonEscape(cmd.storeDealui) + "}";
        cmd.sync->out = candidateId;
        std::lock_guard<std::mutex> lk(g_mtx);
        cmd.sync->done = true;
        g_cv.notify_all();
      } else {
        cmd.sync->out = invokeSync(g_host->vm.env, js.recv, js.global, cmd.sync->name, cmd.sync->argsJson);
        std::lock_guard<std::mutex> lk(g_mtx);
        cmd.sync->done = true;
        g_cv.notify_all();
      }
    }

    if (!pumpTick(*g_host)) {
      OH_LOG_ERROR(LOG_APP, "JSVMHOST pump scope or generation bridge failed");
      retireGenerationRegistration();
      g_generation.clear();
      std::lock_guard<std::mutex> lk(g_mtx);
      g_bootError = "Native generation bridge failed";
      failQueuedCommands(g_bootError);
      for (const auto& entry : g_pending) rejectAsync(entry.second, g_bootError);
      g_pending.clear();
      g_cv.notify_all();
      g_host.reset();
    }
  }
  retireGenerationRegistration();
  g_generation.clear();
  g_host.reset();
}

// The first starter owns boot, including on failure. Called with g_mtx held
// by every boot-triggering entry point; configuration and async submission
// cannot pass one another between reservation, queue insertion and startup.
const char* const HOST_THREAD_UNAVAILABLE = "HOST_FAILED: Native host thread unavailable";

// Called once after the caller has claimed startup under g_mtx.
bool startClaimedHostLocked(SavedBootstrap saved) {
  try {
    g_hostThread = std::thread(hostThreadMain, std::move(saved));
    return true;
  } catch (...) {
    g_bootError = HOST_THREAD_UNAVAILABLE;
    g_hostBooted = true;
    g_cv.notify_all();
    return false;
  }
}

bool ensureHostLocked() {
  if (g_hostStarted) return g_hostThread.joinable();
  g_hostStarted = true;
  return startClaimedHostLocked({});
}

void ensureHost() {
  std::lock_guard<std::mutex> lk(g_mtx);
  ensureHostLocked();
}

std::string napiArgString(napi_env env, napi_value v) {
  size_t len = 0;
  napi_get_value_string_utf8(env, v, nullptr, 0, &len);
  std::string out(len, '\0');
  if (len > 0) napi_get_value_string_utf8(env, v, &out[0], len + 1, &len);
  return out;
}

bool waitForBoot() {
  std::unique_lock<std::mutex> lk(g_mtx);
  return g_cv.wait_for(lk, std::chrono::seconds(30), [] { return g_hostBooted; });
}

// ---- NAPI surface ----

// No host thread owns this completion. Settle on the originating lane after
// releasing g_mtx, since NAPI Promise jobs can reenter a native entry point.
void rejectStartupSubmission(const AsyncOwner& ctx, const std::string& error) {
  public_async::settle(*ctx, true, &error);
  std::lock_guard<std::mutex> lock(ctx->lifetime);
  ctx->producer.release(napi_tsfn_abort);
}

napi_value Sync(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string name = argc >= 1 ? napiArgString(env, argv[0]) : "";
  std::string argsJson = argc >= 2 ? napiArgString(env, argv[1]) : "[]";

  ensureHost();
  if (!waitForBoot()) {
    napi_value result = nullptr;
    napi_create_string_utf8(env, "FAIL boot timed out", NAPI_AUTO_LENGTH, &result);
    return result;
  }
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    if (!g_bootError.empty()) {
      std::string out = "FAIL boot " + g_bootError;
      napi_value result = nullptr;
      napi_create_string_utf8(env, out.c_str(), NAPI_AUTO_LENGTH, &result);
      return result;
    }
  }

  auto task = std::make_shared<SyncTask>();
  task->name = name;
  task->argsJson = argsJson;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    Command cmd;
    cmd.sync = task;
    if (!g_bootError.empty() || g_stop) {
      task->out = "FAIL native host unavailable"; task->done = true;
    } else { g_commands.push_back(cmd); g_cv.notify_all(); }
  }
  std::unique_lock<std::mutex> lk(g_mtx);
  g_cv.wait(lk, [&] { return task->done; });
  std::string out = task->out;

  napi_value result = nullptr;
  napi_create_string_utf8(env, out.c_str(), NAPI_AUTO_LENGTH, &result);
  return result;
}

napi_value Async(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string name = argc >= 1 ? napiArgString(env, argv[0]) : "";
  std::string argsJson = argc >= 2 ? napiArgString(env, argv[1]) : "[]";

  auto ctx = std::make_shared<AsyncCallContext>();
  bool ready = false;
  napi_value promise = public_async::createAsyncCall(env, ctx, ready);
  if (!ready) return promise;

  static std::atomic<long> keySeq{0};
  std::string key = "k" + std::to_string(++keySeq);
  std::string startupError;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    Command cmd;
    cmd.isAsync = true;
    cmd.key = key;
    cmd.name = name;
    cmd.argsJson = argsJson;
    cmd.ctx = ctx;
    ctx->enqueued = std::chrono::steady_clock::now();
    if (ensureHostLocked()) {
      enqueueAsync(std::move(cmd));
      return promise;
    }
    // A configured starter can own startup before it has a worker. Callers
    // must await the configuration barrier; never create a fallback worker.
    startupError = g_bootError.empty() ? "HOST_FAILED: Controller startup submission in progress" : g_bootError;
  }
  rejectStartupSubmission(ctx, startupError);
  return promise;
}

// Only the originating NAPI lane copies the bounded string. The first call
// consumes startup even if its input is invalid; the host must not retry with
// an empty inventory. The returned promise is a complete boot barrier.
napi_value ConfigureSavedBootstrap(napi_env env, napi_callback_info info) {
  constexpr char alreadyClaimed[] = "ALREADY_INITIALIZED: Controller startup already claimed";
  constexpr char setupFailed[] = "HOST_FAILED: Saved inventory completion setup failed";
  bool claimed = false;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    if (!g_hostStarted && !g_stop) {
      g_hostStarted = true;
      claimed = true;
    }
  }
  // Reserve before creating a Promise/TSFN. Their failure path can execute
  // Promise jobs synchronously, so publish terminal boot status before that
  // settlement (and do not hold the host mutex while entering NAPI).
  auto onSetupFailure = [&]() -> const char* {
    if (!claimed) return alreadyClaimed;
    std::lock_guard<std::mutex> lk(g_mtx);
    g_bootError = setupFailed;
    g_hostBooted = true;
    g_cv.notify_all();
    return setupFailed;
  };
  auto ctx = std::make_shared<AsyncCallContext>();
  bool ready = false;
  napi_value promise = public_async::createAsyncCall(env, ctx, ready, onSetupFailure);
  if (!ready) return promise;

  const char* rejection = nullptr;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    if (!claimed) {
      rejection = alreadyClaimed;
    } else {
      SavedBootstrap saved;
      saved.completion = ctx;
      size_t argc = 2, units = 0;
      napi_value argv[2] = {nullptr, nullptr};
      napi_valuetype type = napi_undefined;
      if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 ||
          napi_typeof(env, argv[0], &type) != napi_ok || type != napi_string) {
        saved.inputError = "INVALID_ARGUMENT: Expected saved inventory JSON string";
      } else if (napi_get_value_string_utf16(env, argv[0], nullptr, 0, &units) != napi_ok) {
        saved.inputError = "HOST_FAILED: Could not size saved inventory";
      } else if (units > MAX_SAVED_BOOTSTRAP_UNITS) {
        saved.inputError = "LIMIT: Saved inventory UTF-16 transport bound";
      } else {
        try {
          saved.json.resize(units + 1);
          size_t copied = 0;
          if (napi_get_value_string_utf16(env, argv[0], saved.json.data(), saved.json.size(), &copied) != napi_ok ||
              copied != units) {
            saved.inputError = "HOST_FAILED: Could not copy saved inventory";
          } else {
            saved.json.resize(units);
          }
        } catch (...) {
          saved.inputError = "HOST_FAILED: Could not allocate saved inventory snapshot";
        }
      }
      if (!startClaimedHostLocked(std::move(saved))) rejection = HOST_THREAD_UNAVAILABLE;
    }
  }
  if (rejection) rejectStartupSubmission(ctx, rejection);
  return promise;
}

// ArkTS calls this to deliver a mechanism reply (a full dealCapabilities reply
// JSON object) back into the pump.
napi_value DeliverMechanism(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string replyJson = argc >= 1 ? napiArgString(env, argv[0]) : "";
  if (!replyJson.empty()) {
    std::lock_guard<std::mutex> lk(g_mtx);
    g_replies.push_back(replyJson);
    g_cv.notify_all();
  }
  napi_value result = nullptr;
  napi_get_undefined(env, &result);
  return result;
}

napi_value DeliverGeneration(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {nullptr, nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::lock_guard<std::mutex> lock(g_embeddingMtx);
  bool accepted = !g_generationRetired && env == g_generationEnv && argc == 3 && g_generation.complete(napiArgString(env, argv[0]), napiArgString(env, argv[1]),
      napiArgString(env, argv[2]), GenerationLedger::Clock::now());
  if (accepted) g_cv.notify_all();
  napi_value result = nullptr;
  napi_get_boolean(env, accepted, &result);
  return result;
}

napi_value RegisterGeneration(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_valuetype type = napi_undefined;
  if (argc == 1) napi_typeof(env, argv[0], &type);
  bool registered = false;
  if (type == napi_function) {
    napi_value resource = nullptr;
    napi_create_string_utf8(env, "jsvmhost.generation", NAPI_AUTO_LENGTH, &resource);
    std::lock_guard<std::mutex> lock(g_embeddingMtx);
    // Do not change the originating handler of queued Requests or operations.
    if (!g_generationRegistered && !g_generationRetired) {
      napi_threadsafe_function handle = nullptr;
      if (napi_create_threadsafe_function(env, argv[0], nullptr, resource, 32, 1,
          nullptr, generationFinalize, nullptr, generationCallJs, &handle) == napi_ok) {
        g_generationRegistered = true;
        g_generationEnv = env;
        g_generationProducer.bind(handle);
        registered = napi_add_env_cleanup_hook(env, generationCleanup, &g_generationProducer) == napi_ok;
        if (registered) registered = napi_unref_threadsafe_function(env, handle) == napi_ok;
        if (!registered) retireRegistration(true);
      }
    }
  }
  napi_value result = nullptr;
  napi_get_boolean(env, registered, &result);
  return result;
}

napi_value RegisterEmbedding(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_value handler = argc >= 1 ? argv[0] : nullptr;
  napi_valuetype type;
  napi_typeof(env, handler, &type);
  if (type != napi_function) {
    napi_value result = nullptr;
    napi_get_undefined(env, &result);
    return result;
  }
  napi_value resourceName = nullptr;
  napi_create_string_utf8(env, "jsvmhost.embedding", NAPI_AUTO_LENGTH, &resourceName);
  {
    std::lock_guard<std::mutex> lk(g_embeddingMtx);
    if (g_embeddingTsfn != nullptr) napi_release_threadsafe_function(g_embeddingTsfn, napi_tsfn_release);
    napi_create_threadsafe_function(env, handler, nullptr, resourceName, 0, 1,
        nullptr, nullptr, nullptr, mechCallJs, &g_embeddingTsfn);
  }
  napi_value result = nullptr;
  napi_get_undefined(env, &result);
  return result;
}

// Returns the full compile result JSON (including the fixtureFactories bundle)
// for a loaded experience, or the empty string when unknown.
napi_value GetCompiled(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string id = argc >= 1 ? napiArgString(env, argv[0]) : "";

  std::string out;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    auto it = g_compiledModules.find(id);
    if (it != g_compiledModules.end()) out = it->second;
  }

  napi_value result = nullptr;
  napi_create_string_utf8(env, out.c_str(), NAPI_AUTO_LENGTH, &result);
  return result;
}

// Registers host capability declarations ({moduleName: declSource}) before the
// first generation/check, overriding or extending the baked-in demo capabilities.
napi_value RegisterDeclarations(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string declsJson = argc >= 1 ? napiArgString(env, argv[0]) : "{}";

  ensureHost();
  waitForBoot();
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    if (!g_bootError.empty()) {
      napi_value result = nullptr;
      napi_create_string_utf8(env, g_bootError.c_str(), NAPI_AUTO_LENGTH, &result);
      return result;
    }
  }

  auto task = std::make_shared<SyncTask>();
  task->argsJson = declsJson;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    Command cmd;
    cmd.isRegisterDeclarations = true;
    cmd.sync = task;
    if (!g_bootError.empty() || g_stop) {
      task->out = "FAIL native host unavailable"; task->done = true;
    } else { g_commands.push_back(cmd); g_cv.notify_all(); }
  }
  std::unique_lock<std::mutex> lk(g_mtx);
  g_cv.wait(lk, [&] { return task->done; });
  std::string out = task->out;

  napi_value result = nullptr;
  napi_create_string_utf8(env, out.c_str(), NAPI_AUTO_LENGTH, &result);
  return result;
}

// Stores a compiled candidate (deal, dealui, full compile-result JSON) on the
// host thread and returns the issued candidate id. Runs on the host thread so
// candidateSeq/compiledByCandidate/candidateSource stay single-threaded.
napi_value StoreCompiled(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {nullptr, nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string deal = argc >= 1 ? napiArgString(env, argv[0]) : "";
  std::string dealui = argc >= 2 ? napiArgString(env, argv[1]) : "";
  std::string compiled = argc >= 3 ? napiArgString(env, argv[2]) : "";

  // Direct guarded write (no host-thread round-trip): the generation pump is
  // blocked waiting for this candidate, so a command-queue write would deadlock.
  std::string candidateId;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    candidateId = "cand-" + std::to_string(++g_candidateSeq);
    g_compiledByCandidate[candidateId] = compiled;
    g_candidateSource[candidateId] = "{\"deal\":" + jsonEscape(deal) + ",\"dealui\":" + jsonEscape(dealui) + "}";
  }

  napi_value result = nullptr;
  napi_create_string_utf8(env, candidateId.c_str(), NAPI_AUTO_LENGTH, &result);
  return result;
}

// Returns exact staged runtime/framework/pack bytes and app-supplied host
// declarations to the ArkTS compiler worker. v1.6 standard operations are
// builtins; the retained transport field "std" is an empty object.

napi_value GetCompileAssets(napi_env env, napi_callback_info info) {
  // Generated JSON is trusted packaging output; do not reparse it in C++.
  std::string out = embedding_native::compile_assets;
  out.pop_back();
  out += ",\"hostDecls\":{";
  bool first = true;
  for (const auto& entry : g_hostDecls) {
    if (!first) out += ",";
    first = false;
    out += jsonEscape(entry.first);
    out += ":";
    out += jsonEscape(entry.second);
  }
  out += "}}";
  napi_value result = nullptr;
  napi_create_string_utf8(env, out.c_str(), NAPI_AUTO_LENGTH, &result);
  return result;
}

// Returns the validated fixed checked-input application identity and the exact
// admitted declaration bytes from the native inventory. This is a passive
// internal accessor: it registers no providers, admits no candidate and does
// not compile or execute application source.
napi_value GetCheckedInputs(napi_env env, napi_callback_info info) {
  napi_value result = nullptr;
  napi_create_string_utf8(env, embedding_native::checked_inputs, NAPI_AUTO_LENGTH, &result);
  return result;
}

}  // namespace

EXTERN_C_START
static napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor desc[] = {
      {"sync", nullptr, Sync, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"async", nullptr, Async, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"configureSavedBootstrap", nullptr, ConfigureSavedBootstrap, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"registerEmbedding", nullptr, RegisterEmbedding, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"deliverMechanism", nullptr, DeliverMechanism, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"registerGeneration", nullptr, RegisterGeneration, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"deliverGeneration", nullptr, DeliverGeneration, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getCompiled", nullptr, GetCompiled, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"registerDeclarations", nullptr, RegisterDeclarations, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"storeCompiled", nullptr, StoreCompiled, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getCompileAssets", nullptr, GetCompileAssets, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getCheckedInputs", nullptr, GetCheckedInputs, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
  return exports;
}
EXTERN_C_END

static napi_module jsvmhostModule = {
    .nm_version = 1,
    .nm_flags = 0,
    .nm_filename = nullptr,
    .nm_register_func = Init,
    .nm_modname = "jsvmhost",
    .nm_priv = nullptr,
    .reserved = {0},
};

extern "C" __attribute__((constructor)) void RegisterJsvmhostModule(void) {
  napi_module_register(&jsvmhostModule);
}
