"use strict";
// OHOS-only linkage for one invocation of Android's frozen checking-policy.js.
// The native packager supplies ONLY generationFactories and generationDeclarations,
// and a trusted installShared(scope) function containing the unchanged portable
// scripts (not source or callbacks supplied by an Experience). Its lexical wrapper:
//   function installShared(scope) {
//     const globalThis = scope;
//     let protocolDeclarations = scope.protocolDeclarations;
//     const generationDeclarations = scope.generationDeclarations;
//     const dealCapabilities = scope.dealCapabilities;
//     const dealLoad = scope.dealLoad;
//     const protocolPlain = value => scope.protocolPlain(value);
//     // exact protocol-host.js bytes, then exact checking-policy.js bytes
//   }
// The wrapper keeps portable globals private even during overlapping checks.
// The callbacks own request-local candidate staging and isolated app execution.
// compile(deal, dealui, composition, fresh, restored) and
// step(candidateId, operation, index, payload) return plain JSON records;
// finish(candidateId) and discard(candidateId) return null. All four may be
// async and reject with an operational {code, message}. check/prepare resolve
// {accepted, candidateId, diagnostics}; only compiled policy decides acceptance.
// On failure/disposal the caller retires outstanding transport and reclaims
// staging, including a late compile completion; this binding owns no app code.
globalThis.createOhosChecking = function(factories, declarations, installShared, callbacks) {
  const cache = new Map();
  const checker = 'embedding/checker';
  const syntax = 'embedding/fragment-syntax';
  let scope = Object.create(null);
  let active = false, used = false, operation, rejectRetired, terminal = null;
  let candidate = null;
  const failure = (code, message) => ({code, message});
  function errorOf(error) {
    return failure(error && typeof error.code === 'string' ? error.code : 'CHECK_FAILED',
      error && typeof error.message === 'string' ? error.message : String(error));
  }
  function dispose(error = failure('CANCELLED', 'Checking invocation disposed')) {
    if (terminal !== null) return;
    terminal = errorOf(error);
    active = false;
    cache.clear();
    scope = null;
    callbacks = null;
    if (rejectRetired) rejectRetired(terminal);
  }
  function requireActive() {
    if (!active) throw terminal || failure('CHECK_FAILED', 'Inactive checking invocation');
  }
  function need(condition, message) {
    if (!condition) throw failure('BAD_RESPONSE', message);
  }
  const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const text = v => typeof v === 'string';
  const count = v => Number.isSafeInteger(v) && v >= 0;
  async function request(id, name, args) {
    requireActive();
    try {
      // fragment-syntax is imported by the shared policy graph, but is not
      // invoked by supplied-source run or prepare. No provider or admin lane.
      if (id !== checker || !['compile', 'step', 'finish', 'discard'].includes(name)) {
        throw failure('UNSUPPORTED_MECHANISM', id + '/' + name + ' unavailable during supplied checking');
      }
      if (name === 'compile') {
        need(candidate === null && args.length === 5 && text(args[0]) && text(args[1]) &&
          args[2] === '' && args[3] === false && args[4] === '', 'Invalid supplied checker compile arguments');
      } else if (name === 'step') {
        need(candidate !== null && args.length === 4 && args[0] === candidate && text(args[1]) &&
          count(args[2]) && text(args[3]), 'Invalid checker step arguments');
      } else {
        need(candidate !== null && args.length === 1 && args[0] === candidate, 'Invalid checker settlement arguments');
      }
      const value = await callbacks[name](...args);
      requireActive();
      if (name === 'compile') {
        need(record(value) && typeof value.accepted === 'boolean' && text(value.candidateId) &&
          text(value.diagnostics) && (value.accepted ? value.candidateId !== '' && record(value.manifest) :
            value.candidateId === '' && value.diagnostics !== ''), 'Invalid checker compile response');
        if (value.accepted) candidate = value.candidateId;
      } else if (name === 'step') {
        need(record(value) && typeof value.ok === 'boolean' && text(value.diagnostics) && text(value.tree) &&
          count(value.handlers) && count(value.providerCalls) && (value.ok || value.diagnostics !== ''),
          'Invalid checker step response');
      } else {
        need(value === null, 'Invalid checker settlement response');
      }
      return value;
    } catch (error) {
      // Transport failure is never source feedback, even if its error code
      // happens to be one caught by compiled candidate validation.
      dispose(error);
      throw terminal;
    }
  }
  let logUnits = 0;
  function log(value) {
    logUnits += String(value).length;
    if (logUnits > 4096) throw failure('LIMIT', 'Checking console limit exceeded');
  }
  const process = Object.seal({env:Object.freeze({DEAL_DIAGNOSTICS_JSON:'1'}),
    stdout:Object.freeze({write:log}), stderr:Object.freeze({write:log}), exitCode:0});
  const console = Object.freeze({log, error:log});
  function resolve(parent, name) {
    if (!name.startsWith('./') && !name.startsWith('../')) {
      throw failure('CHECK_FAILED', 'Non-bundle checking import ' + name);
    }
    const parts = parent.split('/'); parts.pop();
    for (const part of name.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!parts.length) throw failure('CHECK_FAILED', 'Checking module escapes bundle');
        parts.pop();
      } else parts.push(part);
    }
    const path = parts.join('/').replace(/\.js$/, '');
    return path === checker || path === syntax ? path : path + '.js';
  }
  function load(id) {
    if (cache.has(id)) return cache.get(id).exports;
    if (id === checker || id === syntax) {
      if (!Object.hasOwn(declarations, id)) throw failure('CHECK_FAILED', 'Missing checking ABI ' + id);
      const exports = scope.protocolHost(id, declarations[id], load('deal/runtime.js'));
      cache.set(id, {exports});
      return exports;
    }
    if (!Object.hasOwn(factories, id)) throw failure('CHECK_FAILED', 'Missing checking module ' + id);
    const module = {exports:Object.create(null)};
    cache.set(id, module);
    factories[id](name => load(resolve(id, name)), module, module.exports, process, console);
    return module.exports;
  }
  scope.protocolDeclarations = Object.freeze({});
  scope.generationDeclarations = declarations;
  scope.dealCapabilities = Object.freeze({request});
  scope.dealLoad = (supplied, entryId) => {
    if (supplied !== factories || entryId !== 'isolated-check.js') {
      throw failure('CHECK_FAILED', 'Invalid checking policy entry');
    }
    const entry = load(entryId);
    // Android's frozen wrapper predates the fifth `restored` argument. Supply
    // the explicit empty text for this lane (not a change to the compiled entry).
    return {entry:{
      run:{$f:(deal, dealui, composition, fresh) => {
        operation = entry.run.$f(deal, dealui, composition, fresh, '');
        return operation;
      }},
      prepare:{$f:id => { operation = entry.prepare.$f(id); return operation; }}
    }};
  };
  async function invoke(source, candidateId) {
    if (used || terminal !== null) throw terminal || failure('CHECK_FAILED', 'Checking invocation already used');
    if (candidateId === null ? !(record(source) && text(source.deal) && text(source.dealui)) :
      !(text(candidateId) && candidateId !== '')) {
      throw failure('INVALID_ARGUMENT', 'Checking invocation requires a supplied source pair or candidate identity');
    }
    candidate = candidateId;
    used = true;
    active = true;
    const retired = new Promise((_, reject) => { rejectRetired = reject; });
    // Attach the observer before starting policy: a synchronous callback
    // failure or disposal may settle retirement before the first await.
    retired.catch(() => {});
    try {
      installShared(scope);
      scope.startCheckingPolicy(factories, source, candidateId);
      if (!operation) throw failure('CHECK_FAILED', 'Checking policy did not start');
      await Promise.race([operation, retired]);
      requireActive();
      const snapshot = JSON.parse(scope.checkingPolicySnapshot());
      const result = snapshot.result;
      need(snapshot.done && snapshot.error === null && record(result) && typeof result.accepted === 'boolean' &&
        text(result.candidateId) && text(result.diagnostics), 'Invalid checking policy result');
      return result;
    } catch (error) {
      throw terminal || errorOf(error);
    } finally {
      active = false;
      cache.clear();
      scope = null;
      operation = null;
      rejectRetired = null;
      // Releasing the callbacks is safe: a pending transport already owns
      // its call; disposal prevents every subsequent callback invocation.
      callbacks = null;
    }
  }
  return Object.freeze({
    check: source => invoke(source, null),
    prepare: candidateId => invoke(null, candidateId),
    dispose
  });
};
