#include "napi/native_api.h"
#include "hilog/log.h"
#include "ark_runtime/jsvm.h"
#include "controller_bundle.h"
#include "generation-timing.h"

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

#ifndef LOG_DOMAIN
#define LOG_DOMAIN 0x3200
#endif
#ifndef LOG_TAG
#define LOG_TAG "JSVMHOST"
#endif

namespace {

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

// Transport bridge. Mirrors harness.test.mjs drive() loop, but the pump is
// NONBLOCKING: __bridgeTake() services in-isolate mock mechanisms synchronously
// (delivering their replies immediately) and returns ONE pending native
// mechanism op (a session/control op) as JSON for the C++ pump to route to the
// ArkTS embedding over the thread-safe function. The C++ pump later delivers
// that op's reply through __bridgeDeliver(). The pump never blocks waiting for
// a mechanism to finish.
const char* BRIDGE_JS = R"JS(
(function () {
  // Host-provisioned per-Session update wait capacity, matching Android's
  // EmbeddingConfig.updateWaits default. The compiled controller validates the
  // configuration and owns admission/settlement; this bridge only carries it.
  const UPDATE_WAITS = 8;
  var SESSION = { run: true, next: true, dispatch: true, close: true };
  var pendingOps = [];
  var pendingGenerateOps = [];
  var pendingGenOps = [];
  var pendingHttpOps = [];
  var genSeq = 0;
  var generationMeta = {};
  var requestGenerationConfigs = {};
  globalThis.__bridgeTake = function () {
    var batch = JSON.parse(dealCapabilities.take());
    var syncReplies = [];
    for (var i = 0; i < batch.length; i++) {
      var op = batch[i];
      if (SESSION[op.function] || op.function === 'published') { pendingOps.push(op); continue; }
      if (op.id === 0) continue;
      if (op.function === 'generate') { pendingGenerateOps.push(op); continue; }
      if (op.module && op.module.indexOf('embedding/') === 0) { pendingGenOps.push(op); continue; }
      var m = JSON.parse(__mechanism(op.function, op.args));
      if (m.ok) syncReplies.push({ id: op.id, ok: true, value: m.value });
      else syncReplies.push({ id: op.id, ok: false, error: { code: m.code, message: m.message } });
    }
    if (syncReplies.length > 0) dealCapabilities.deliver(syncReplies);
    if (pendingOps.length > 0) return JSON.stringify(pendingOps.shift());
    return "";
  };
  globalThis.__takeGenerate = function () {
    if (pendingGenerateOps.length === 0) return "";
    var op = pendingGenerateOps.shift();
    var payload = op.args[1] || {};
    var ctx = payload.context || {};
    var genId = "gen-" + (++genSeq);
    generationMeta[genId] = { opId: String(op.id), title: payload.title || "" };
    try {
      var configJson = requestGenerationConfigs[op.args[0]];
      delete requestGenerationConfigs[op.args[0]];
      if (configJson === undefined) throw new Error('Missing request generation configuration');
      __doGenerate(genId, ctx.json || "", configJson);
    } catch (e) {
      generationMeta[genId].error = String(e);
      generationStates.set(genId, { done: true, result: null,
        error: { code: 'GENERATION_FAILED', message: String(e) } });
    }
    return genId;
  };
  // Generation configuration (intent/capabilities/schema) is supplied by the app
  // through configureGeneration(); the host no longer hardcodes a domain catalogue,
  // fact parser or intent.
  globalThis.configureGeneration = function (configJson) {
    globalThis.__generationConfig = configJson;
    return "";
  };
  // Starts one generation run under the issued genId: the app-supplied
  // generation config (intent/capabilities/schema) + the context snapshot feed
  // the generation orchestration, which reports its terminal state through
  // generationSnapshot(genId).
  globalThis.__doGenerate = function (genId, contextJson, configJson) {
    try {
      var config = JSON.parse(configJson);
      var snap = JSON.parse(__doInvoke("snapshot", JSON.stringify([config.schema, contextJson])));
      var capabilities = config.capabilities || [];
      var declarations = config.declarations || '';
      var catalog = (declarations !== '' ? declarations + '\n\nFull descriptions:\n' : '') + JSON.stringify(capabilities);
      var input = { intent: config.intent || '', context: { id: snap.value.id }, capabilities: capabilities, repairStrategy: config.repairStrategy === undefined ? 'delta' : config.repairStrategy, catalog: catalog };
      runGeneration(generationFactories, input, genId);
      return "";
    } catch (e) {
      generationStates.set(genId || 'default', { done: true, result: null,
        error: { code: "GENERATION_FAILED", message: String(e) } });
      return JSON.stringify({ ok: false, error: { code: "GENERATION_FAILED", message: String(e) } });
    }
  };
  globalThis.__generationMeta = function (genId) {
    return JSON.stringify(generationMeta[genId] || {});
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
      return JSON.stringify({ ok: true, value: r.value });
    }
    return "";
  };
  globalThis.__doCall = function (key, name, argsJson) {
    if (name === 'cancelGeneration') {
      var cancelArgs = JSON.parse(argsJson);
      // Host-owned configuration must retire even when canonical cancellation
      // fails. The controller still owns request retention and cancellation policy.
      delete requestGenerationConfigs[cancelArgs[0]];
      try {
        var cancelled = globalThis.protocolInvoke('cancel', cancelArgs);
        publicResults.set(key, { done: true, value: cancelled });
      } catch (e) {
        publicResults.set(key, { done: true, error: {
          code: e.code || 'EMBEDDING_FAILED', message: e.message || 'Cancellation failed'
        } });
      }
      return '';
    }
    if (name === 'prepareGeneration') {
      // Host-local composite, not a portable protocol export. No yield or default
      // config access between canonical snapshot/request and config capture.
      try {
        var args = JSON.parse(argsJson);
        var configJson = args[0];
        var config = JSON.parse(configJson);
        var context = globalThis.protocolInvoke('snapshot', [config.schema, args[1]]);
        // application.deal's consumer ABI takes a string ID; its wrapper builds refs.
        var request = globalThis.protocolInvoke('request', [args[2], args[3], context.id]);
        requestGenerationConfigs[request.id] = configJson;
        publicResults.set(key, { done: true, value: request });
      } catch (e) {
        publicResults.set(key, { done: true, error: {
          code: e.code || 'EMBEDDING_FAILED', message: e.message || 'Generation setup failed'
        } });
      }
      return '';
    }
    return globalThis.protocolCall(key, name, JSON.parse(argsJson));
  };
  globalThis.__doInvoke = function (name, argsJson) {
    try {
      var value = globalThis.protocolInvoke(name, JSON.parse(argsJson));
      if (name === 'request') requestGenerationConfigs[value.id] = globalThis.__generationConfig || '{}';
      if (name === 'cancel') delete requestGenerationConfigs[JSON.parse(argsJson)[0]];
      return JSON.stringify({ ok: true, value: value });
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
  globalThis.__bootController = function (factories, consumer) {
    globalThis.protocolInitialize(factories, consumer, {
      seed: "harness",
      waits: UPDATE_WAITS,
      contracts: [],
      health: { incomplete: false, active: false, code: "", lost: 0 },
      capturing: false,
      saved: []
    });
    return "";
    try {
      var config = JSON.parse(globalThis.__generationConfig || '{}');
      var snap = JSON.parse(__doInvoke("snapshot", JSON.stringify([config.schema, contextJson])));
      var capabilities = config.capabilities || [];
      var declarations = config.declarations || '';
      var catalog = (declarations !== '' ? declarations + '\n\nFull descriptions:\n' : '') + JSON.stringify(capabilities);
      var input = { intent: config.intent || '', context: { id: snap.value.id }, capabilities: capabilities, repairStrategy: config.repairStrategy === undefined ? 'delta' : config.repairStrategy, catalog: catalog };
      runGeneration(generationFactories, input, genId);
      return "";
    } catch (e) {
      return JSON.stringify({ ok: false, error: { code: "GENERATION_FAILED", message: String(e) } });
    }
  };
  // Trusted policy-data JSON-shape mechanisms (mirror of the Android
  // embedding/policy-data host). Pure JSON normalization, no domain policy.
  globalThis.__policyData = function (fn, args) {
    if (fn === 'parse') {
      try {
        var parsed = JSON.parse(args[0]);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object');
        // Mechanisms return transport records. protocolHost owns the one
        // conversion to DEAL runtime tables; pre-converting here loses Map
        // entries when the transport record is admitted a second time.
        return parsed;
      } catch (e) { var err = new Error('Expected JSON object'); err.code = 'INVALID_JSON'; throw err; }
    }
    if (fn === 'sha256') {
      // Pure JS SHA-256 (FIPS 180-4) over UTF-8 bytes, lowercase hex digest.
      var utf8 = (function (s) {
        var out = [];
        for (var i = 0; i < s.length; i++) {
          var c = s.charCodeAt(i);
          if (c < 0x80) { out.push(c); }
          else if (c < 0x800) { out.push(0xC0 | (c >> 6), 0x80 | (c & 63)); }
          else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
            var c2 = s.charCodeAt(i + 1);
            if (c2 >= 0xDC00 && c2 <= 0xDFFF) {
              var cp = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00);
              out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
              i++;
            } else { out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)); }
          } else { out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)); }
        }
        return out;
      })(String(args[0]));
      var K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
      var H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
      var bitLen = utf8.length * 8;
      utf8.push(0x80);
      while (utf8.length % 64 !== 56) utf8.push(0);
      var hi = Math.floor(bitLen / 0x100000000), lo = bitLen >>> 0;
      for (var b = 3; b >= 0; b--) utf8.push((hi >>> (b * 8)) & 255);
      for (var b2 = 3; b2 >= 0; b2--) utf8.push((lo >>> (b2 * 8)) & 255);
      var w = new Array(64);
      for (var chunk = 0; chunk < utf8.length; chunk += 64) {
        for (var i2 = 0; i2 < 16; i2++) {
          w[i2] = (utf8[chunk + i2 * 4] << 24) | (utf8[chunk + i2 * 4 + 1] << 16) | (utf8[chunk + i2 * 4 + 2] << 8) | utf8[chunk + i2 * 4 + 3];
        }
        for (var i3 = 16; i3 < 64; i3++) {
          var s0 = ((w[i3 - 15] >>> 7) | (w[i3 - 15] << 25)) ^ ((w[i3 - 15] >>> 18) | (w[i3 - 15] << 14)) ^ (w[i3 - 15] >>> 3);
          var s1 = ((w[i3 - 2] >>> 17) | (w[i3 - 2] << 15)) ^ ((w[i3 - 2] >>> 19) | (w[i3 - 2] << 13)) ^ (w[i3 - 2] >>> 10);
          w[i3] = (w[i3 - 16] + s0 + w[i3 - 7] + s1) >>> 0;
        }
        var a = H[0], b0 = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
        for (var i4 = 0; i4 < 64; i4++) {
          var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
          var ch = (e & f) ^ (~e & g);
          var temp1 = (h + S1 + ch + K[i4] + w[i4]) >>> 0;
          var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
          var maj = (a & b0) ^ (a & c) ^ (b0 & c);
          var temp2 = (S0 + maj) >>> 0;
          h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b0; b0 = a; a = (temp1 + temp2) >>> 0;
        }
        H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b0) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
        H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
      }
      var hex = '';
      for (var i5 = 0; i5 < 8; i5++) { hex += ('00000000' + H[i5].toString(16)).slice(-8); }
      return hex;
    }
    if (fn === 'member') return args[0][args[1]];
    if (fn === 'stringMember') return args[0][args[1]];
    if (fn === 'lowercase') return String(args[0]).toLowerCase();
    if (fn === 'utf16Length') return String(args[0]).length;
    if (fn === 'contextEntries') {
      var obj = JSON.parse(args[0]);
      var entries = [];
      for (var k in obj) { if (typeof obj[k] === 'string') entries.push({ key: k, value: obj[k] }); }
      return JSON.stringify({ entries: entries });
    }
    if (fn === 'catalogJson') {
      function legacyType(v) {
        var fields = v.fields || [];
        var converted = {};
        var optionalFields = [];
        for (var i = 0; i < fields.length; i++) {
          var f = fields[i];
          converted[f.name] = legacyType(f.type);
          if (f.optional) optionalFields.push(f.name);
        }
        v.fields = converted;
        v.optionalFields = optionalFields;
        if (v.element !== null && v.element !== undefined) v.element = legacyType(v.element);
        return v;
      }
      var capabilities = args[0];
      for (var c = 0; c < capabilities.length; c++) {
        var fs = capabilities[c].functions || [];
        for (var j = 0; j < fs.length; j++) {
          var fn = fs[j];
          var ps = fn.parameters || [];
          for (var p = 0; p < ps.length; p++) { ps[p].type = legacyType(ps[p].type); }
          fn.result = legacyType(fn.result);
        }
      }
      return JSON.stringify(capabilities);
    }
    throw new Error('Unknown policy-data function ' + fn);
  };

  // Trusted choice-protocol mechanisms (mirror of ChoiceProtocol.kt).
  globalThis.__protocol = function (fn, args) {
    if (fn === 'questions') {
      var questions = args[0];
      var aliases = {};
      var decisions = {};
      for (var i = 0; i < questions.length; i++) {
        var q = questions[i];
        var criteria = {};
        var names = [];
        for (var j = 0; j < q.options.length; j++) {
          criteria[q.options[j].name] = q.options[j].description;
          names.push(q.options[j].name);
        }
        aliases[q.name] = names;
        decisions[q.name] = { type: 'choice', instructions: q.instructions, criteria: criteria };
      }
      return JSON.stringify({ questions: aliases, decisionQuestions: decisions });
    }
    if (fn === 'answers') {
      var raw = args[0];
      var questions = args[1];
      var issued = {};
      for (var i = 0; i < questions.length; i++) {
        var names = [];
        for (var j = 0; j < questions[i].options.length; j++) names.push(questions[i].options[j].name);
        issued[questions[i].name] = names;
      }
      function rejected(reason) { return { accepted: false, answers: [], reason: reason }; }
      var parsed;
      try { parsed = JSON.parse(raw); } catch (e) { return rejected('CHOICE_JSON'); }
      if (parsed === null || typeof parsed !== 'object') return rejected('CHOICE_SHAPE');
      var keys = Object.keys(parsed);
      for (var i = 0; i < keys.length; i++) { if (keys[i] !== 'answers' && keys[i] !== 'typedAnswers') return rejected('CHOICE_SHAPE'); }
      var selected = parsed.answers;
      if (selected === undefined || selected === null || typeof selected !== 'object') return rejected('CHOICE_SHAPE');
      globalThis.__lastChoice = JSON.stringify(selected);
      var issuedNames = Object.keys(issued);
      if (Object.keys(selected).length !== issuedNames.length) return rejected('CHOICE_SHAPE');
      for (var i = 0; i < issuedNames.length; i++) { if (!Object.prototype.hasOwnProperty.call(selected, issuedNames[i])) return rejected('CHOICE_SHAPE'); }
      var answers = [];
      for (var i = 0; i < issuedNames.length; i++) {
        var name = issuedNames[i];
        var choice = selected[name];
        if (typeof choice !== 'string' || issued[name].indexOf(choice) === -1) return rejected('CHOICE_ALIAS');
        answers.push({ question: name, choice: choice, probabilities: [], confidence: null });
      }
      return { accepted: true, answers: answers, reason: '' };
    }
    if (fn === 'envelope') return JSON.stringify(args[0]);
    throw new Error('Unknown protocol function ' + fn);
  };

  globalThis.__generationTake = function () {
    var batch = JSON.parse(dealCapabilities.take());
    if (pendingGenOps.length > 0) {
      var deferred = pendingGenOps.splice(0);
      batch = deferred.concat(batch);
    }
    var replies = [];
    for (var i = 0; i < batch.length; i++) {
      var op = batch[i];
      if (op.id === 0) continue;
      if (op.module === 'embedding/model' || op.module === 'embedding/chooser' || op.module === 'embedding/checker') { pendingHttpOps.push(op); continue; }
      if (op.module === 'embedding/policy-data' || op.module === 'embedding/protocol') {
        try {
          var value = op.module === 'embedding/policy-data' ? __policyData(op.function, op.args) : __protocol(op.function, op.args);
          replies.push({ id: op.id, ok: true, value: value });
        } catch (e) {
          replies.push({ id: op.id, ok: false, error: { code: e.code || 'HOST_FAILED', message: e.message || 'Host function failed' } });
        }
        continue;
      }
      var m = JSON.parse(__mechanismGeneration(op.module, op.function, op.args));
      if (m.ok) replies.push({ id: op.id, ok: true, value: m.value });
      else replies.push({ id: op.id, ok: false, error: { code: m.code, message: m.message } });
    }
    if (replies.length > 0) dealCapabilities.deliver(replies);
    if (pendingHttpOps.length > 0) return JSON.stringify(pendingHttpOps.shift());
    return "";
  };
  globalThis.__generationSnapshot = function (genId) { return generationSnapshot(genId); };
})();
)JS";

std::atomic<bool> g_jsvmInited{false};

void ensureInit() {
  if (!g_jsvmInited.exchange(true)) {
    JSVM_InitOptions initOptions = {0};
    JSVM_Status initSt = OH_JSVM_Init(&initOptions);
    OH_LOG_INFO(LOG_APP, "JSVMHOST OH_JSVM_Init status=%{public}d", (int)initSt);
  }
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

struct MechError { std::string code; std::string message; };

extern std::mutex g_mtx;
extern std::map<std::string, std::string> g_compiledModules;
extern std::map<std::string, std::string> g_generationMetrics;
extern std::deque<std::pair<long, std::string>> g_observationEvents;
extern long g_observationSeq;
extern std::condition_variable g_cv;
extern std::deque<std::string> g_replies;
void fireEmbedding(const std::string& opJson);

JSVM_Status runScriptSource(JSVM_Env env, const char* source, std::string* err);

// Waits for one ArkTS mechanism reply (delivered via DeliverMechanism), drains
// the reply queue, and delivers the replies into the isolate via __bridgeDeliver.
// Returns false on timeout.
static bool waitForGenerationReply(JSVM_Env env, JSVM_Value recv, JSVM_Value global) {
  std::vector<std::string> replies;
  {
    std::unique_lock<std::mutex> lk(g_mtx);
    bool ready = g_cv.wait_for(lk, std::chrono::seconds(120), [] { return !g_replies.empty(); });
    if (!ready) return false;
    while (!g_replies.empty()) { replies.push_back(g_replies.front()); g_replies.pop_front(); }
  }
  std::string array = "[";
  for (size_t i = 0; i < replies.size(); i++) { if (i) array += ","; array += replies[i]; }
  array += "]";
  JSVM_Value deliverFn = nullptr;
  OH_JSVM_GetNamedProperty(env, global, "__bridgeDeliver", &deliverFn);
  JSVM_Value arg = nullptr;
  OH_JSVM_CreateStringUtf8(env, array.c_str(), JSVM_AUTO_LENGTH, &arg);
  JSVM_Value ignored = nullptr;
  return OH_JSVM_CallFunction(env, recv, deliverFn, 1, &arg, &ignored) == JSVM_OK;
}

// Host capability declarations (module name -> declaration source) exposed to
// the on-device compiler as externals. Populated at runtime by registerDeclarations() so
// apps can ship their own capability surface as rawfile resources without a
// native rebuild. Accessed only on the host thread.
std::map<std::string, std::string> g_hostDecls;  // Supplied by the consuming app, never baked-in demo ABI.

// Candidate registry, guarded by g_mtx: the ArkTS compiler worker stores the compiled
// result from the ArkTS thread; dispatch('generate') reads it on the host thread.
int g_candidateSeq = 0;
std::map<std::string, std::string> g_compiledByCandidate;
std::map<std::string, std::string> g_candidateSource;

// Accumulated ArkWeb compile time (nanoseconds) for the current generate pass,
// written by the ArkTS checker lane via recordCompileNs and read by dispatch on
// the host thread. Reset at the start of every generate.
std::atomic<long long> g_arkwebCompileNs{0};

struct NativeMechanisms {
  int sequence = 0;
  int candidateSeq = 0;
  long long compileNs = 0;
  std::map<std::string, std::string> compiledByExperience;  // experience id -> compiled modules JSON
  std::map<std::string, std::string> compiledByCandidate;   // candidate id -> compiled modules JSON
  std::map<std::string, std::string> candidateSource;       // candidate id -> {deal,dealui} JSON

  // Bounded extractor for a simple JSON string field ("<key>":"<value>").
  static std::string jsonStringField(const std::string& json, const std::string& key) {
    std::string needle = "\"" + key + "\":\"";
    size_t start = json.find(needle);
    if (start == std::string::npos) return "";
    start += needle.size();
    size_t end = json.find("\"", start);
    if (end == std::string::npos) return "";
    return json.substr(start, end - start);
  }

  // Bounded extractor for a simple JSON boolean field ("<key>":true|false).
  static bool jsonBoolField(const std::string& json, const std::string& key) {
    std::string needle = "\"" + key + "\":";
    size_t start = json.find(needle);
    if (start == std::string::npos) return false;
    start += needle.size();
    while (start < json.size() && (json[start] == ' ' || json[start] == '\t')) start++;
    if (json.compare(start, 4, "true") == 0) return true;
    return false;
  }

  // Bounded extractor for a simple JSON integer field ("<key>":<digits>).
  static int jsonIntField(const std::string& json, const std::string& key) {
    std::string needle = "\"" + key + "\":";
    size_t start = json.find(needle);
    if (start == std::string::npos) return 0;
    start += needle.size();
    size_t end = json.find_first_of(",}", start);
    if (end == std::string::npos) return 0;
    try { return std::stoi(json.substr(start, end - start)); } catch (...) { return 0; }
  }

  // Extracts the raw JSON value (string, object or array) for a key, matching
  // nested braces/brackets and quoted spans. Returns the empty string when the
  // key is absent or malformed.
  static std::string jsonRawField(const std::string& json, const std::string& key) {
    std::string needle = "\"" + key + "\":";
    size_t start = json.find(needle);
    if (start == std::string::npos) return "";
    start += needle.size();
    while (start < json.size() && (json[start] == ' ' || json[start] == '\n' || json[start] == '\t')) start++;
    if (start >= json.size()) return "";
    char c = json[start];
    if (c == '"') {
      size_t end = start + 1;
      bool escape = false;
      while (end < json.size()) {
        char ch = json[end];
        if (escape) escape = false;
        else if (ch == '\\') escape = true;
        else if (ch == '"') break;
        end++;
      }
      if (end >= json.size()) return "";
      return json.substr(start, end - start + 1);
    }
    if (c != '{' && c != '[') return "";
    char open = c;
    char close = (c == '{') ? '}' : ']';
    int depth = 0;
    bool inString = false;
    bool escape = false;
    for (size_t i = start; i < json.size(); i++) {
      char ch = json[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch == '\\') escape = true;
        else if (ch == '"') inString = false;
      } else {
        if (ch == '"') inString = true;
        else if (ch == open) depth++;
        else if (ch == close) { depth--; if (depth == 0) return json.substr(start, i - start + 1); }
      }
    }
    return "";
  }

  // Joins the "message" fields found inside a compiler "diagnostics" envelope
  // into a bounded, readable summary. Empty when the envelope is absent.
  static std::string diagnosticsSummary(const std::string& result) {
    std::string raw = jsonRawField(result, "diagnostics");
    if (raw.empty()) return "";
    std::string out;
    size_t pos = 0;
    const std::string needle = "\"message\":\"";
    while ((pos = raw.find(needle, pos)) != std::string::npos) {
      pos += needle.size();
      size_t end = raw.find("\"", pos);
      if (end == std::string::npos) break;
      std::string msg = raw.substr(pos, end - pos);
      if (!out.empty()) out += "; ";
      out += msg;
      pos = end + 1;
      if (out.size() > 1024) break;
    }
    return out;
  }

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

  // Services one trusted generation external (module + function) and returns the
  // JSON value to deliver. model/chooser return a fixed checked envelope until
  // the gateway transport lands; the checker runs in the JIT'd ArkTS lane;
  // discovery/observer are stubbed here.
  std::string generationHandle(JSVM_Env env, const std::string& module, const std::string& fn, JSVM_Value args) {
    // model/chooser/checker route to the ArkTS lane only (__generationTake
    // fires them as HTTP ops); no sync fallback exists anymore.
    if (module == "embedding/discovery") {
      // Local contract catalog built by __doGenerate, surfaced as the prompt's
      // "AVAILABLE CONTRACTS" section. Empty until generation has disclosed one.
      JSVM_Value global = nullptr;
      OH_JSVM_GetGlobal(env, &global);
      JSVM_Value catalog = nullptr;
      if (OH_JSVM_GetNamedProperty(env, global, "__catalog", &catalog) == JSVM_OK) {
        std::string catalogStr = jsString(env, catalog);
        if (!catalogStr.empty()) return jsonEscape(catalogStr);
      }
      return "\"[]\"";
    }
    if (module == "embedding/observer") {
      if (fn != "record") throw MechError{"HOST_FAILED", "Untrusted observer function " + fn};
      std::string stage = jsString(env, arrAt(env, args, 0));
      std::string outcome = jsString(env, arrAt(env, args, 1));
      std::string code = jsString(env, arrAt(env, args, 2));
      long seq = ++g_observationSeq;
      std::string event = "{\"trace\":\"\",\"span\":\"\",\"parent\":\"\",\"stage\":" + jsonEscape(stage) +
        ",\"outcome\":" + jsonEscape(outcome) + ",\"code\":" + jsonEscape(code) +
        ",\"experience\":\"\",\"session\":\"\",\"operation\":\"\",\"target\":\"\",\"durationMs\":0,\"version\":1,\"sequence\":" +
        std::to_string(seq) + ",\"time\":\"\",\"elapsed\":\"\",\"artifact\":\"\",\"content\":\"\",\"bytes\":0,\"sha256\":\"\"}";
      {
        std::lock_guard<std::mutex> lk(g_mtx);
        g_observationEvents.push_back({seq, event});
        while (g_observationEvents.size() > 512) g_observationEvents.pop_front();
      }
      return "null";
    }
    if (module == "embedding/policy-data") {
      // parse is the only lane the model fallback reaches (candidate-check
      // envelope parsing). The remaining policy-data functions are wired with
      // the app-linked catalogue policy.
      if (fn == "parse") {
        std::string input = jsString(env, arrAt(env, args, 0));
        if (input.empty() || input[0] != '{') throw MechError{"INVALID_JSON", "Expected JSON object"};
        return input;
      }
      throw MechError{"HOST_FAILED", "Untrusted policy-data function " + fn};
    }
    throw MechError{"HOST_FAILED", "Untrusted generation module " + module};
  }


  // pump the externals, and return the terminal snapshot JSON.
  std::string runGeneration(JSVM_Env env, const std::string& contextJson) {
    JSVM_Value global = nullptr, recv = nullptr;
    OH_JSVM_GetGlobal(env, &global);
    OH_JSVM_GetUndefined(env, &recv);

    JSVM_Value doGen = nullptr;
    OH_JSVM_GetNamedProperty(env, global, "__doGenerate", &doGen);
    JSVM_Value ignored = nullptr;
    JSVM_Value arg = nullptr;
    OH_JSVM_CreateStringUtf8(env, contextJson.c_str(), JSVM_AUTO_LENGTH, &arg);
    if (OH_JSVM_CallFunction(env, recv, doGen, 1, &arg, &ignored) != JSVM_OK) {
      throw MechError{"GENERATION_FAILED", "runGeneration failed: " + pendingException(env)};
    }

    JSVM_VM vm = nullptr;
    OH_JSVM_GetVM(env, &vm);

    for (int tick = 0; tick < 2000; tick++) {
      OH_JSVM_PerformMicrotaskCheckpoint(vm);
      JSVM_Value takeFn = nullptr;
      OH_JSVM_GetNamedProperty(env, global, "__generationTake", &takeFn);
      JSVM_Value takeOut = nullptr;
      if (OH_JSVM_CallFunction(env, recv, takeFn, 0, nullptr, &takeOut) != JSVM_OK) {
        throw MechError{"GENERATION_FAILED", "generation take failed: " + pendingException(env)};
      }
      std::string httpOp = jsString(env, takeOut);
      if (!httpOp.empty()) OH_LOG_INFO(LOG_APP, "JSVMHOST genTake httpOp=%{public}s", httpOp.substr(0, 240).c_str());
      OH_JSVM_PerformMicrotaskCheckpoint(vm);
      if (!httpOp.empty()) {
        fireEmbedding(httpOp);
        if (!waitForGenerationReply(env, recv, global)) {
          throw MechError{"GENERATION_FAILED", "Generation reply timeout"};
        }
        OH_JSVM_PerformMicrotaskCheckpoint(vm);
      }
      JSVM_Value snapFn = nullptr;
      OH_JSVM_GetNamedProperty(env, global, "__generationSnapshot", &snapFn);
      JSVM_Value snapOut = nullptr;
      if (OH_JSVM_CallFunction(env, recv, snapFn, 0, nullptr, &snapOut) != JSVM_OK) {
        throw MechError{"GENERATION_FAILED", "generation snapshot failed: " + pendingException(env)};
      }
      std::string snap = jsString(env, snapOut);
      if (snap.find("\"done\":true") != std::string::npos) return snap;
    }
    throw MechError{"GENERATION_FAILED", "Generation timeout"};
  }

  std::string dispatch(JSVM_Env env, const std::string& fn, JSVM_Value args) {
    if (fn == "generate") {
      JSVM_Value reqObj = arrAt(env, args, 1);
      JSVM_Value contextObj = nullptr;
      OH_JSVM_GetNamedProperty(env, reqObj, "context", &contextObj);
      std::string contextJson = objField(env, contextObj, "json");
      compileNs = 0;
      g_arkwebCompileNs.store(0);
      auto genStart = std::chrono::steady_clock::now();
      std::string snap = runGeneration(env, contextJson);
      long long totalMs = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - genStart).count();
      std::string candidateId = jsonStringField(snap, "candidateId");
      std::string compiled;
      std::string sourceJson;
      {
        std::lock_guard<std::mutex> lk(g_mtx);
        auto it = g_compiledByCandidate.find(candidateId);
        if (candidateId.empty() || it == g_compiledByCandidate.end()) {
          throw MechError{"CANDIDATE_REJECTED", snap};
        }
        compiled = it->second;
        sourceJson = g_candidateSource[candidateId];
      }
      std::string id = "exp-" + std::to_string(++sequence);
      compiledByExperience[id] = compiled;
      {
        std::lock_guard<std::mutex> lk(g_mtx);
        g_compiledModules[id] = compiled;
      }
      std::string title = objField(env, arrAt(env, args, 1), "title");
      if (title.empty()) title = "Generated";
      std::string choiceJson = "";
      {
        JSVM_Value global = nullptr;
        OH_JSVM_GetGlobal(env, &global);
        JSVM_Value lc = nullptr;
        if (OH_JSVM_GetNamedProperty(env, global, "__lastChoice", &lc) == JSVM_OK) {
          choiceJson = jsString(env, lc);
        }
      }
      bool usedFallback = snap.find("\"usedFallback\":true") != std::string::npos;
      int attempts = jsonIntField(snap, "attempts");
      if (attempts < 1) attempts = 1;
      long long compileMs = (compileNs + g_arkwebCompileNs.load()) / 1000000;
      std::string splitJson = "";
      {
        JSVM_Value global = nullptr;
        OH_JSVM_GetGlobal(env, &global);
        JSVM_Value split = nullptr;
        if (OH_JSVM_GetNamedProperty(env, global, "__compileSplitMs", &split) == JSVM_OK) {
          splitJson = jsString(env, split);
        }
      }
      std::string metrics = "{\"totalMs\":" + std::to_string(totalMs) + ",\"compileMs\":" + std::to_string(compileMs) +
        ",\"split\":" + (splitJson.empty() ? "null" : splitJson) +
        ",\"source\":\"" + std::string(usedFallback ? "model" : "policy") +
        "\",\"answers\":" + (choiceJson.empty() ? "null" : choiceJson) + "}";
      {
        std::lock_guard<std::mutex> lk(g_mtx);
        g_generationMetrics[id] = metrics;
      }
      return "{\"experience\":{\"id\":" + jsonEscape(id) + ",\"title\":" + jsonEscape(title) +
             ",\"origin\":\"source\",\"attempts\":" + std::to_string(attempts) + "},\"source\":" + sourceJson + "}";
    }
    if (fn == "forget") {
      JSVM_Value exp = arrAt(env, args, 0);
      std::string id = objField(env, exp, "id");
      compiledByExperience.erase(id);
      {
        std::lock_guard<std::mutex> lk(g_mtx);
        g_compiledByCandidate.clear();
        g_candidateSource.clear();
        g_compiledModules.erase(id);
        g_generationMetrics.erase(id);
      }
      return "null";
    }
    if (fn == "refresh") {
      JSVM_Value global = nullptr;
      OH_JSVM_GetGlobal(env, &global);
      JSVM_Value catalog = nullptr;
      if (OH_JSVM_GetNamedProperty(env, global, "__catalog", &catalog) == JSVM_OK) {
        std::string catalogStr = jsString(env, catalog);
        if (!catalogStr.empty()) return catalogStr;
      }
      return "[]";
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

JSVM_Value generationMechanismCallback(JSVM_Env env, JSVM_CallbackInfo info) {
  size_t argc = 3;
  JSVM_Value argv[3] = {nullptr, nullptr, nullptr};
  void* data = nullptr;
  OH_JSVM_GetCbInfo(env, info, &argc, argv, nullptr, &data);
  NativeMechanisms* host = static_cast<NativeMechanisms*>(data);
  std::string module = jsString(env, argv[0]);
  std::string fn = jsString(env, argv[1]);
  OH_LOG_INFO(LOG_APP, "JSVMHOST genmech %{public}s.%{public}s", module.c_str(), fn.c_str());
  std::string json;
  try {
    std::string value = host->generationHandle(env, module, fn, argv[2]);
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
  JSVM_HandleScope handleScope = nullptr;

  ~VmCtx() {
    if (handleScope != nullptr) OH_JSVM_CloseHandleScope(env, handleScope);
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

// Invokes globalThis.configureGeneration(configJson), storing the app's intent,
// capabilities and context schema for the next generation.
std::string configureGeneration(JSVM_Env env, const std::string& configJson) {
  JSVM_Value global = nullptr, recv = nullptr, fn = nullptr;
  OH_JSVM_GetGlobal(env, &global);
  OH_JSVM_GetUndefined(env, &recv);
  OH_JSVM_GetNamedProperty(env, global, "configureGeneration", &fn);
  JSVM_Value arg = nullptr;
  OH_JSVM_CreateStringUtf8(env, configJson.c_str(), JSVM_AUTO_LENGTH, &arg);
  JSVM_Value ignored = nullptr;
  if (OH_JSVM_CallFunction(env, recv, fn, 1, &arg, &ignored) != JSVM_OK) return "";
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
  JSVM_CallbackStruct genMechCb;
  VmCtx vm;
  JSVM_Value global = nullptr;
  JSVM_Value recv = nullptr;
};

bool bootHost(VmHost& host, std::string& err) {
  JSVM_Status st = OH_JSVM_CreateVM(nullptr, &host.vm.vm);
  if (st != JSVM_OK) { err = "CreateVM status=" + std::to_string((int)st); return false; }
  st = OH_JSVM_OpenVMScope(host.vm.vm, &host.vm.vmScope);
  if (st != JSVM_OK) { err = "OpenVMScope status=" + std::to_string((int)st); return false; }
  st = OH_JSVM_CreateEnv(host.vm.vm, 0, nullptr, &host.vm.env);
  if (st != JSVM_OK) { err = "CreateEnv status=" + std::to_string((int)st); return false; }
  st = OH_JSVM_OpenEnvScope(host.vm.env, &host.vm.envScope);
  if (st != JSVM_OK) { err = "OpenEnvScope status=" + std::to_string((int)st); return false; }
  st = OH_JSVM_OpenHandleScope(host.vm.env, &host.vm.handleScope);
  if (st != JSVM_OK) { err = "OpenHandleScope status=" + std::to_string((int)st); return false; }

  JSVM_Env env = host.vm.env;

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
  OH_JSVM_GetGlobal(env, &host.global);
  OH_JSVM_SetNamedProperty(env, host.global, "__mechanism", mechFn);

  JSVM_Value genMechFn = nullptr;
  host.genMechCb = {generationMechanismCallback, &host.mechanism};
  if (OH_JSVM_CreateFunction(env, "generationMechanism", JSVM_AUTO_LENGTH, &host.genMechCb, &genMechFn) != JSVM_OK) {
    err = "CreateFunction(generationMechanism)"; return false;
  }
  OH_JSVM_SetNamedProperty(env, host.global, "__mechanismGeneration", genMechFn);

  if (runScriptSource(env, BRIDGE_JS, &err) != JSVM_OK) { err = "bridge " + err; return false; }


  if (runScriptSource(env, embedding_native::generation_session, &err) != JSVM_OK) {
    err = "generation-session " + err; return false;
  }
  // Each emitted bundle retains its own graph and runtime. In particular UI
  // module bytes may differ between compilations despite sharing a module path.
  JSVM_Value bundles = nullptr;
  if (OH_JSVM_CreateObject(env, &bundles) != JSVM_OK) { err = "CreateObject(bundles)"; return false; }
  for (const auto& bundle : embedding_native::bundles) {
    JSVM_Value factories = nullptr;
    if (OH_JSVM_CreateObject(env, &factories) != JSVM_OK) { err = "CreateObject(factories)"; return false; }
    for (std::size_t i = 0; i < bundle.count; ++i) {
      const auto& module = bundle.modules[i];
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
  if (OH_JSVM_SetNamedProperty(env, host.global, "__nativeBundles", bundles) != JSVM_OK) {
    err = "SetNamedProperty(bundles)"; return false;
  }
  OH_JSVM_GetUndefined(env, &host.recv);
  if (runScriptSource(env, embedding_native::bootstrap, &err) != JSVM_OK) { err = "boot " + err; return false; }
  return true;
}

// ---- Host thread: single owner of the VM ----
//
// One mutex guards all cross-thread state: the command queue (sync tasks),
// pending async calls, the ArkTS reply queue, boot status and stop flag.

struct AsyncCallContext {
  napi_deferred deferred = nullptr;
  napi_threadsafe_function tsfn = nullptr;
  std::string result;
  bool completionReady = false;
  bool failed = false;
  std::string error;
  std::chrono::steady_clock::time_point enqueued;
};

struct SyncTask {
  std::string name;
  std::string argsJson;
  bool done = false;
  std::string out;
};

struct Command {
  bool isAsync = false;
  bool isConfigureGeneration = false;
  bool isRegisterDeclarations = false;
  bool isStoreCompiled = false;
  std::shared_ptr<SyncTask> sync;
  std::string key;
  std::string name;
  std::string argsJson;
  std::string storeDeal;
  std::string storeDealui;
  std::string storeCompiled;
  AsyncCallContext* ctx = nullptr;  // owned by NAPI Async; resolved then released
};

std::unique_ptr<VmHost> g_host;
std::string g_bootError;
std::mutex g_mtx;
std::condition_variable g_cv;
bool g_hostBooted = false;
bool g_stop = false;
std::atomic<bool> g_hostStarted{false};
std::thread g_hostThread;

std::deque<Command> g_commands;
std::deque<std::string> g_replies;            // full dealCapabilities reply JSONs from ArkTS
std::map<std::string, AsyncCallContext*> g_pending;  // protocol key -> ctx

// Deferred generate operations: genId -> the reply target (dealCapabilities op
// id + tool title). The reply is delivered once the generation completes.
struct PendingGeneration {
  std::string genId;
  std::string opId;
  std::string title;
  long long startMs = 0;  // steady_clock millis when the generation was registered
  GenerationTiming timing;
};
std::map<std::string, PendingGeneration> g_pendingGenerations;
std::map<int, std::string> g_generationOperations;

// Experience id -> full compile result JSON (including the fixtureFactories
// bundle), written on the host thread during load and read by GetCompiled.
std::map<std::string, std::string> g_compiledModules;

// Experience id -> generation metrics/provenance JSON, written during generate
// and read by the GenerationMetrics native export.
std::map<std::string, std::string> g_generationMetrics;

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

void asyncFinalize(napi_env env, void* data, void* hint) {
  delete static_cast<AsyncCallContext*>(data);
}

void asyncResolveJs(napi_env env, napi_value js_callback, void* context, void* data) {
  AsyncCallContext* ctx = static_cast<AsyncCallContext*>(context);
  if (ctx == nullptr) return;
  if (env == nullptr) {
    napi_release_threadsafe_function(ctx->tsfn, napi_tsfn_release);
    return;
  }
  if (ctx->failed) {
    napi_value message = nullptr;
    napi_create_string_utf8(env, ctx->error.c_str(), NAPI_AUTO_LENGTH, &message);
    napi_value error = nullptr;
    napi_create_error(env, nullptr, message, &error);
    napi_reject_deferred(env, ctx->deferred, error);
  } else {
    napi_value result = nullptr;
    napi_create_string_utf8(env, ctx->result.c_str(), NAPI_AUTO_LENGTH, &result);
    napi_resolve_deferred(env, ctx->deferred, result);
  }
  napi_release_threadsafe_function(ctx->tsfn, napi_tsfn_release);
}

// Builds the generate reply value (experience/source JSON) from a completed
// generation snapshot, mirroring dispatch('generate')'s finalization.
static std::string buildGenerateReply(VmHost& host, const PendingGeneration& gen, const std::string& snap, const std::string& candidateId) {
  std::string compiled;
  std::string sourceJson;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    auto it = g_compiledByCandidate.find(candidateId);
    if (it == g_compiledByCandidate.end()) return "null";
    compiled = it->second;
    sourceJson = g_candidateSource[candidateId];
  }
  std::string id = "exp-" + std::to_string(++host.mechanism.sequence);
  host.mechanism.compiledByExperience[id] = compiled;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    g_compiledModules[id] = compiled;
  }
  std::string title = gen.title;
  if (title.empty()) title = "Generated";
  bool usedFallback = snap.find("\"usedFallback\":true") != std::string::npos;
  int attempts = NativeMechanisms::jsonIntField(snap, "attempts");
  if (attempts < 1) attempts = 1;
  long long firstAttemptMs = NativeMechanisms::jsonIntField(snap, "firstAttemptMs");
  long long repairMs = NativeMechanisms::jsonIntField(snap, "repairMs");
  long long attempt0Ms = NativeMechanisms::jsonIntField(snap, "attempt0Ms");
  long long attempt1Ms = NativeMechanisms::jsonIntField(snap, "attempt1Ms");
  long long attempt2Ms = NativeMechanisms::jsonIntField(snap, "attempt2Ms");
  if (firstAttemptMs < 0) firstAttemptMs = 0;
  if (repairMs < 0) repairMs = 0;
  long long nowMs = std::chrono::duration_cast<std::chrono::milliseconds>(
      std::chrono::steady_clock::now().time_since_epoch()).count();
  long long totalMs = gen.startMs > 0 ? nowMs - gen.startMs : 0;
  if (totalMs < 0) totalMs = 0;
  std::string splitJson = "";
  std::string choiceJson = "";
  {
    JSVM_Value global = nullptr;
    OH_JSVM_GetGlobal(host.vm.env, &global);
    JSVM_Value split = nullptr;
    if (OH_JSVM_GetNamedProperty(host.vm.env, global, "__compileSplitMs", &split) == JSVM_OK) {
      splitJson = jsString(host.vm.env, split);
    }
    JSVM_Value lc = nullptr;
    if (OH_JSVM_GetNamedProperty(host.vm.env, global, "__lastChoice", &lc) == JSVM_OK) {
      choiceJson = jsString(host.vm.env, lc);
    }
  }
  std::string metrics = "{\"totalMs\":" + std::to_string(totalMs) +
      gen.timing.jsonFields() +
      ",\"generationId\":" + jsonEscape(gen.genId) +
      ",\"firstAttemptMs\":" + std::to_string(firstAttemptMs) +
      ",\"repairMs\":" + std::to_string(repairMs) +
      ",\"attemptMs\":[" + std::to_string(attempt0Ms) + "," + std::to_string(attempt1Ms) + "," + std::to_string(attempt2Ms) + "]" +
      ",\"attempts\":" + std::to_string(attempts) +
      ",\"split\":" + (splitJson.empty() ? "null" : splitJson) +
      ",\"source\":\"" + std::string(usedFallback ? "model" : "policy") +
      "\",\"answers\":" + (choiceJson.empty() ? "null" : choiceJson) + "}";
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    g_generationMetrics[id] = metrics;
  }
  return "{\"experience\":{\"id\":" + jsonEscape(id) + ",\"title\":" + jsonEscape(title) +
         ",\"origin\":\"source\",\"attempts\":" + std::to_string(attempts) + "},\"source\":" + sourceJson + "}";
}

// Checks each pending generation's snapshot and, once done, appends its
// deferred generate reply (ok or rejected) to the reply batch.
static void finalizeGenerations(VmHost& host, JSVM_Env env, std::vector<std::string>& replies) {
  if (g_pendingGenerations.empty()) return;
  JSVM_Value snapFn = nullptr;
  OH_JSVM_GetNamedProperty(env, host.global, "__generationSnapshot", &snapFn);
  std::vector<std::string> doneIds;
  for (auto& entry : g_pendingGenerations) {
    const std::string& genId = entry.first;
    PendingGeneration& gen = entry.second;
    JSVM_Value arg = nullptr;
    OH_JSVM_CreateStringUtf8(env, genId.c_str(), JSVM_AUTO_LENGTH, &arg);
    JSVM_Value out = nullptr;
    if (OH_JSVM_CallFunction(env, host.recv, snapFn, 1, &arg, &out) != JSVM_OK) continue;
    std::string snap = jsString(env, out);
    if (snap.find("\"done\":true") == std::string::npos) continue;
    std::string candidateId = NativeMechanisms::jsonStringField(snap, "candidateId");
    if (candidateId.empty()) {
      std::string errMsg = NativeMechanisms::jsonStringField(snap, "message");
      if (errMsg.empty()) {
        std::string diag = NativeMechanisms::jsonRawField(snap, "diagnostics");
        if (diag.size() >= 2 && diag.front() == '"' && diag.back() == '"') {
          std::string unesc = diag.substr(1, diag.size() - 2);
          std::string plain;
          for (size_t i = 0; i < unesc.size(); i++) {
            if (unesc[i] == '\\' && i + 1 < unesc.size() && (unesc[i + 1] == '"' || unesc[i + 1] == '\\')) {
              plain += unesc[i + 1];
              i++;
            } else {
              plain += unesc[i];
            }
          }
          diag = plain;
        }
        if (!diag.empty()) errMsg = diag;
      }
      if (errMsg.empty()) errMsg = "Generation failed";
      if (errMsg.size() > 600) errMsg = errMsg.substr(0, 600);
      replies.push_back("{\"id\":" + gen.opId + ",\"ok\":false,\"error\":{\"code\":\"CANDIDATE_REJECTED\",\"message\":" + jsonEscape(errMsg) + "}}");
    } else {
      replies.push_back("{\"id\":" + gen.opId + ",\"ok\":true,\"value\":" + buildGenerateReply(host, gen, snap, candidateId) + "}");
    }
    doneIds.push_back(genId);
  }
  for (const auto& id : doneIds) g_pendingGenerations.erase(id);
}

// True means ownership left the worker: callback owns it on success; on closing
// only native cleanup remains possible. Other statuses retain the exact envelope
// and TSFN for the next pump tick; never erase an unposted live deferred.
bool postAsyncCompletion(AsyncCallContext* ctx) {
  const napi_status status = napi_call_threadsafe_function(ctx->tsfn, nullptr, napi_tsfn_nonblocking);
  if (status == napi_ok) return true;
  if (status == napi_closing) {
    napi_release_threadsafe_function(ctx->tsfn, napi_tsfn_release);
    return true;
  }
  return false;
}

// Runs one pump pass: take a native op, deliver ArkTS replies, complete any
// finished async calls. Returns true if the VM had any work.
void pumpTick(VmHost& host) {
  JSVM_Env env = host.vm.env;
  JSVM_VM vm = host.vm.vm;

  OH_JSVM_PerformMicrotaskCheckpoint(vm);

  // 1. Take one native mechanism op (generate ops are deferred).
  JSVM_Value takeFn = nullptr;
  OH_JSVM_GetNamedProperty(env, host.global, "__bridgeTake", &takeFn);
  JSVM_Value takeOut = nullptr;
  if (OH_JSVM_CallFunction(env, host.recv, takeFn, 0, nullptr, &takeOut) == JSVM_OK) {
    std::string opJson = jsString(env, takeOut);
    if (!opJson.empty() && opJson != "[]") fireEmbedding(opJson);
  } else {
    OH_LOG_WARN(LOG_APP, "JSVMHOST bridgeTake failed: %{public}s", pendingException(env).c_str());
  }
  OH_JSVM_PerformMicrotaskCheckpoint(vm);

  // 2. Start any deferred generate ops (non-blocking; each registers a pending
  //    generation whose reply is delivered on completion).
  JSVM_Value takeGenFn = nullptr;
  OH_JSVM_GetNamedProperty(env, host.global, "__takeGenerate", &takeGenFn);
  JSVM_Value metaFn = nullptr;
  OH_JSVM_GetNamedProperty(env, host.global, "__generationMeta", &metaFn);
  for (;;) {
    JSVM_Value genOut = nullptr;
    if (OH_JSVM_CallFunction(env, host.recv, takeGenFn, 0, nullptr, &genOut) != JSVM_OK) break;
    std::string genId = jsString(env, genOut);
    if (genId.empty()) break;
    PendingGeneration gen;
    gen.genId = genId;
    gen.startMs = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
    JSVM_Value metaArg = nullptr;
    OH_JSVM_CreateStringUtf8(env, genId.c_str(), JSVM_AUTO_LENGTH, &metaArg);
    JSVM_Value metaOut = nullptr;
    if (OH_JSVM_CallFunction(env, host.recv, metaFn, 1, &metaArg, &metaOut) == JSVM_OK) {
      std::string meta = jsString(env, metaOut);
      gen.opId = NativeMechanisms::jsonStringField(meta, "opId");
      gen.title = NativeMechanisms::jsonStringField(meta, "title");
    }
    g_pendingGenerations[genId] = gen;
  }

  // 3. Fire pending generation HTTP ops (model/checker) non-blockingly.
  JSVM_Value genTakeFn = nullptr;
  OH_JSVM_GetNamedProperty(env, host.global, "__generationTake", &genTakeFn);
  for (;;) {
    JSVM_Value httpOut = nullptr;
    if (OH_JSVM_CallFunction(env, host.recv, genTakeFn, 0, nullptr, &httpOut) != JSVM_OK) break;
    std::string httpOp = jsString(env, httpOut);
    if (httpOp.empty()) break;
    const std::string generationId = NativeMechanisms::jsonStringField(httpOp, "generationId");
    if (!generationId.empty()) g_generationOperations[NativeMechanisms::jsonIntField(httpOp, "id")] = generationId;
    fireEmbedding(httpOp);
  }
  OH_JSVM_PerformMicrotaskCheckpoint(vm);

  // 4. Collect replies: drained ArkTS replies + finalized generations.
  std::vector<std::string> replies;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    while (!g_replies.empty()) { replies.push_back(g_replies.front()); g_replies.pop_front(); }
  }
  for (const auto& reply : replies) {
    auto owner = g_generationOperations.find(NativeMechanisms::jsonIntField(reply, "id"));
    if (owner == g_generationOperations.end()) continue;
    auto generation = g_pendingGenerations.find(owner->second);
    if (generation != g_pendingGenerations.end()) {
      const std::string timing = NativeMechanisms::jsonRawField(reply, "timing");
      generation->second.timing.record(NativeMechanisms::jsonStringField(timing, "phase"),
          NativeMechanisms::jsonIntField(timing, "workMs"), NativeMechanisms::jsonIntField(timing, "queueMs"),
          NativeMechanisms::jsonIntField(timing, "worker"));
    }
    g_generationOperations.erase(owner);
  }
  finalizeGenerations(host, env, replies);

  if (!replies.empty()) {
    std::string array = "[";
    for (size_t i = 0; i < replies.size(); i++) {
      if (i) array += ",";
      array += replies[i];
    }
    array += "]";
    JSVM_Value deliverFn = nullptr;
    OH_JSVM_GetNamedProperty(env, host.global, "__bridgeDeliver", &deliverFn);
    JSVM_Value arg = nullptr;
    OH_JSVM_CreateStringUtf8(env, array.c_str(), JSVM_AUTO_LENGTH, &arg);
    JSVM_Value ignored = nullptr;
    if (OH_JSVM_CallFunction(env, host.recv, deliverFn, 1, &arg, &ignored) != JSVM_OK) {
      OH_LOG_WARN(LOG_APP, "JSVMHOST bridgeDeliver failed: %{public}s", pendingException(env).c_str());
    }
    OH_JSVM_PerformMicrotaskCheckpoint(vm);
  }

  // 5. Complete any finished async calls.
  JSVM_Value resultFn = nullptr;
  OH_JSVM_GetNamedProperty(env, host.global, "__bridgeResult", &resultFn);
  std::vector<std::string> doneKeys;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    for (const auto& entry : g_pending) {
      if (entry.second->completionReady) {
        if (postAsyncCompletion(entry.second)) doneKeys.push_back(entry.first);
        continue;
      }
      JSVM_Value keyVal = nullptr;
      OH_JSVM_CreateStringUtf8(env, entry.first.c_str(), JSVM_AUTO_LENGTH, &keyVal);
      JSVM_Value r = nullptr;
      if (OH_JSVM_CallFunction(env, host.recv, resultFn, 1, &keyVal, &r) != JSVM_OK) continue;
      std::string s = jsString(env, r);
      if (s.empty()) {
        if (std::chrono::steady_clock::now() - entry.second->enqueued
            > std::chrono::minutes(40)) {
          entry.second->failed = true;
          entry.second->error = "generation timed out (native watchdog)";
          entry.second->completionReady = true;
          if (postAsyncCompletion(entry.second)) doneKeys.push_back(entry.first);
        }
        continue;
      }
      entry.second->result = s;
      entry.second->failed = false;
      entry.second->completionReady = true;
      if (postAsyncCompletion(entry.second)) doneKeys.push_back(entry.first);
    }
    for (const auto& key : doneKeys) g_pending.erase(key);
  }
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

void rejectAsync(AsyncCallContext* ctx, const std::string& error) {
  ctx->failed = true;
  ctx->error = error;
  if (napi_call_threadsafe_function(ctx->tsfn, nullptr, napi_tsfn_nonblocking) != napi_ok) {
    napi_release_threadsafe_function(ctx->tsfn, napi_tsfn_release);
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

void hostThreadMain() {
  ensureInit();
  g_host = std::make_unique<VmHost>();
  std::string err;
  bool ok = bootHost(*g_host, err);
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    if (!ok) {
      g_bootError = err.empty() ? "Host boot failed" : err;
      failQueuedCommands(g_bootError);
    }
    g_hostBooted = true;
    g_cv.notify_all();
  }
  if (!ok) {
    g_host.reset();
    return;
  }

  for (;;) {
    Command cmd;
    bool hasCmd = false;
    {
      std::unique_lock<std::mutex> lk(g_mtx);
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
      if (cmd.isAsync) {
        // Issue protocolCall(key, name, argsJson), register pending.
        setupCheckpoint("entry", cmd, 0);
        JSVM_Env env = g_host->vm.env;
        JSVM_Value doCall = nullptr;
        OH_JSVM_GetNamedProperty(env, g_host->global, "__doCall", &doCall);
        JSVM_Value keyVal = nullptr, nameVal = nullptr, argsVal = nullptr;
        OH_JSVM_CreateStringUtf8(env, cmd.key.c_str(), JSVM_AUTO_LENGTH, &keyVal);
        OH_JSVM_CreateStringUtf8(env, cmd.name.c_str(), JSVM_AUTO_LENGTH, &nameVal);
        OH_JSVM_CreateStringUtf8(env, cmd.argsJson.c_str(), JSVM_AUTO_LENGTH, &argsVal);
        JSVM_Value argv[3] = {keyVal, nameVal, argsVal};
        JSVM_Value ignored = nullptr;
        const JSVM_Status callStatus = OH_JSVM_CallFunction(env, g_host->recv, doCall, 3, argv, &ignored);
        setupCheckpoint("exit", cmd, 0);
        if (callStatus != JSVM_OK) {
          rejectAsync(cmd.ctx, "call(" + cmd.name + ") " + pendingException(env));
        } else {
          std::lock_guard<std::mutex> lk(g_mtx);
          g_pending[cmd.key] = cmd.ctx;
        }
        OH_JSVM_PerformMicrotaskCheckpoint(g_host->vm.vm);

      } else if (cmd.isConfigureGeneration) {
        cmd.sync->out = configureGeneration(g_host->vm.env, cmd.sync->argsJson);
        std::lock_guard<std::mutex> lk(g_mtx);
        cmd.sync->done = true;
        g_cv.notify_all();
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
        cmd.sync->out = invokeSync(g_host->vm.env, g_host->recv, g_host->global, cmd.sync->name, cmd.sync->argsJson);
        std::lock_guard<std::mutex> lk(g_mtx);
        cmd.sync->done = true;
        g_cv.notify_all();
      }
    }

    pumpTick(*g_host);
  }
  g_host.reset();
}

void ensureHost() {
  bool expected = false;
  if (g_hostStarted.compare_exchange_strong(expected, true)) {
    g_hostThread = std::thread(hostThreadMain);
  }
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
    g_commands.push_back(cmd);
    g_cv.notify_all();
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

  napi_deferred deferred = nullptr;
  napi_value promise = nullptr;
  napi_create_promise(env, &deferred, &promise);

  AsyncCallContext* ctx = new AsyncCallContext();
  ctx->deferred = deferred;

  napi_value resourceName = nullptr;
  napi_create_string_utf8(env, "jsvmhost.async", NAPI_AUTO_LENGTH, &resourceName);
  if (napi_create_threadsafe_function(env, nullptr, nullptr, resourceName, 0, 1,
        ctx, asyncFinalize, ctx, asyncResolveJs, &ctx->tsfn) != napi_ok) {
    delete ctx;
    napi_value message = nullptr;
    napi_create_string_utf8(env, "Threadsafe function creation failed", NAPI_AUTO_LENGTH, &message);
    napi_value error = nullptr;
    napi_create_error(env, nullptr, message, &error);
    napi_reject_deferred(env, deferred, error);
    return promise;
  }

  static std::atomic<long> keySeq{0};
  std::string key = "k" + std::to_string(++keySeq);
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    Command cmd;
    cmd.isAsync = true;
    cmd.key = key;
    cmd.name = name;
    cmd.argsJson = argsJson;
    cmd.ctx = ctx;
    ctx->enqueued = std::chrono::steady_clock::now();
    enqueueAsync(std::move(cmd));
  }
  ensureHost();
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

// Configures the generation intent/capabilities/schema before the next generate.
napi_value ConfigureGeneration(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string configJson = argc >= 1 ? napiArgString(env, argv[0]) : "{}";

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
  task->argsJson = configJson;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    Command cmd;
    cmd.isConfigureGeneration = true;
    cmd.sync = task;
    g_commands.push_back(cmd);
    g_cv.notify_all();
  }
  std::unique_lock<std::mutex> lk(g_mtx);
  g_cv.wait(lk, [&] { return task->done; });
  std::string out = task->out;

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
    g_commands.push_back(cmd);
    g_cv.notify_all();
  }
  std::unique_lock<std::mutex> lk(g_mtx);
  g_cv.wait(lk, [&] { return task->done; });
  std::string out = task->out;

  napi_value result = nullptr;
  napi_create_string_utf8(env, out.c_str(), NAPI_AUTO_LENGTH, &result);
  return result;
}

// Returns the generation metrics/provenance JSON for a generated experience, or
// the empty string when unknown.
napi_value GenerationMetrics(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string id = argc >= 1 ? napiArgString(env, argv[0]) : "";

  std::string out;
  {
    std::lock_guard<std::mutex> lk(g_mtx);
    auto it = g_generationMetrics.find(id);
    if (it != g_generationMetrics.end()) out = it->second;
  }

  napi_value result = nullptr;
  napi_create_string_utf8(env, out.c_str(), NAPI_AUTO_LENGTH, &result);
  return result;
}

// Accumulates the ArkWeb compile time (nanoseconds) reported by the ArkTS
// checker lane into the current generate pass. The dispatch('generate') arm
// resets g_arkwebCompileNs at the start and folds it into compileMs at the end.
napi_value RecordCompileNs(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  int64_t ns = 0;
  if (argc >= 1) napi_get_value_int64(env, argv[0], &ns);
  if (ns > 0) g_arkwebCompileNs.fetch_add(ns);
  napi_value result = nullptr;
  napi_get_undefined(env, &result);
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

}  // namespace

EXTERN_C_START
static napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor desc[] = {
      {"sync", nullptr, Sync, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"async", nullptr, Async, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"registerEmbedding", nullptr, RegisterEmbedding, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"deliverMechanism", nullptr, DeliverMechanism, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getCompiled", nullptr, GetCompiled, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"generationMetrics", nullptr, GenerationMetrics, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"configureGeneration", nullptr, ConfigureGeneration, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"registerDeclarations", nullptr, RegisterDeclarations, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"storeCompiled", nullptr, StoreCompiled, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getCompileAssets", nullptr, GetCompileAssets, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"recordCompileNs", nullptr, RecordCompileNs, nullptr, nullptr, nullptr, napi_default, nullptr},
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
