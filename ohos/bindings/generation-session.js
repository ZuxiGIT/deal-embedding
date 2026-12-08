"use strict";
// OHOS-only administration linkage. Factories and their ABI inventory are immutable
// inputs; every invocation evaluates its own CommonJS graph, including the runtime.
globalThis.createOhosGeneration = function(factories, entryId, declarations, work, config, send, issue, unsupported, appendViewNodes) {
  const cache = new Map(), contexts = new Map();
  const contextType = '@$external/embedding/GenerationContext';
  const wireType = '@$external/embedding/WireType';
  const catalogueType = '[@$external/embedding/CapabilityContract]';
  const responseType = '@$external/embedding/inference/Response';
  const classes = new Map();
  for (const exports of Object.values(declarations)) for (const spec of Object.values(exports)) {
    if (spec.$k === 'class') classes.set(spec.$d, spec.$fields);
  }
  let rt;
  function fail(code, message) { throw rt.errorValue(code, message); }
  function record(descriptor, value) {
    if (descriptor[0] === '?') return value === null ? null : record(descriptor.slice(1), value);
    if (descriptor[0] === '[') {
      return rt.admitHostArray(descriptor, value.map(item => record(descriptor.slice(1, -1), item)));
    }
    if (descriptor[0] !== '@') return value;
    const spec = classes.get(descriptor);
    if (!spec) fail('BAD_RESPONSE', 'Unknown generation record ' + descriptor);
    const fields = Object.fromEntries(spec.filter(f => Object.hasOwn(value, f.name))
      .map(f => [f.name, record(f.$d, value[f.name])]));
    return rt.classPlan(descriptor, spec.map(f => ({name:f.name, descriptor:f.$d, optional:f.optional})), fields);
  }
  function plain(descriptor, value) {
    if (descriptor[0] === '?') return value === null ? null : plain(descriptor.slice(1), value);
    if (descriptor[0] === '[') return value.map(item => plain(descriptor.slice(1, -1), item));
    if (descriptor[0] !== '@') return value;
    return Object.fromEntries(classes.get(descriptor).filter(f => Object.hasOwn(value, f.name))
      .map(f => [f.name, plain(f.$d, value[f.name])]));
  }
  function context(handle) {
    const held = contexts.get(handle.id);
    if (!held) fail('INVALID_HANDLE', 'Unissued generation context');
    return held;
  }
  // Match Android CapabilityBindings.declarations: ordered contract/function/parameter
  // slots, positional names and recursive array types; no backend configuration.
  function type(t) {
    return t.kind === 'array' ? type(t.element) + '[]' : t.kind === 'record' ? 'Record<string, unknown>' : t.kind;
  }
  function declare(contracts) {
    return contracts.map(c => '// ' + c.module + '\n' + c.functions.map(f =>
      'export function ' + f.name + '(' + f.parameters.map((p, i) => 'arg' + i + ': ' + type(p.type)).join(', ') +
      '): Promise<' + type(f.result) + '>;').join('\n')).join('\n');
  }
  const methods = {
    embedding: {contextJson: value => context(value).json, contextSchema: value => record(wireType, context(value).schema)},
    'embedding/policy-data': {
      catalogJson: async value => JSON.stringify(plain(catalogueType, value)),
      capabilityDeclarations: async value => declare(plain(catalogueType, value))
    },
    'embedding/construction-identity': {issue: async () => await issue()},
    'embedding/fragment-syntax': {appendViewNodes: async input => {
      if (typeof input !== 'string') fail('BAD_REQUEST', 'Invalid appendViewNodes argument');
      let value;
      try { value = await appendViewNodes(input); }
      catch (error) { fail(error.code, error.message); }
      if (typeof value !== 'string') fail('BAD_RESPONSE', 'Invalid appendViewNodes result');
      return value;
    }},
    'embedding/inference': {dispatch: async request => {
      let value;
      try { value = await send(plain('@$external/embedding/inference/Request', request)); }
      catch (error) { fail(error.code, error.message); }
      if (!value || Object.keys(value).length !== 3 || ['content', 'finish', 'refusal'].some(k =>
        !Object.hasOwn(value, k) || typeof value[k] !== 'string')) fail('BAD_RESPONSE', 'Invalid inference response');
      return record(responseType, value);
    }}
  };
  function host(id) {
    return Object.freeze(Object.fromEntries(Object.entries(declarations[id]).map(([name, spec]) => {
      if (spec.$k === 'class') return [name, {$kind:'class', $classname:spec.$d}];
      const local = Object.hasOwn(methods, id) && Object.hasOwn(methods[id], name) ? methods[id][name] : null;
      if (local) return [name, local];
      const unavailable = () => {
        const message = id + '/' + name + ' is not implemented for OHOS generation';
        // Missing infrastructure is not a candidate diagnostic. No compiled catch
        // can turn this absent adapter into a repair or another transport call.
        unsupported(message);
        fail('UNSUPPORTED_MECHANISM', message);
      };
      return [name, spec.$d.startsWith('async') ? async () => unavailable() : unavailable];
    })));
  }
  function resolve(parent, name) {
    const external = name.replace(/\.js$/, '');
    if (Object.hasOwn(declarations, external)) return external;
    if (!name.startsWith('./') && !name.startsWith('../')) fail('HOST_FAILED', 'Unissued generation import ' + name);
    const parts = parent.split('/'); parts.pop();
    for (const part of name.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!parts.length) fail('HOST_FAILED', 'Generation module escapes bundle');
        parts.pop();
      } else parts.push(part);
    }
    const path = parts.join('/');
    if (Object.hasOwn(declarations, path.replace(/\.js$/, ''))) return path.replace(/\.js$/, '');
    return path.endsWith('.js') ? path : path + '.js';
  }
  let logUnits = 0;
  function log(value) {
    logUnits += String(value).length;
    if (logUnits > 4096) fail('LIMIT', 'Generation console limit exceeded');
  }
  const process = Object.seal({env:Object.freeze({DEAL_DIAGNOSTICS_JSON:'1'}), stdout:Object.freeze({write:log}),
    stderr:Object.freeze({write:log}), exitCode:0});
  const console = Object.freeze({log, error:log});
  function load(id) {
    if (cache.has(id)) return cache.get(id).exports;
    if (Object.hasOwn(declarations, id)) {
      const exports = host(id);
      cache.set(id, {exports});
      return exports;
    }
    if (!Object.hasOwn(factories, id)) fail('HOST_FAILED', 'Missing generation module ' + id);
    const module = {exports:Object.create(null)};
    cache.set(id, module);
    factories[id](name => load(resolve(id, name)), module, module.exports, process, console);
    return module.exports;
  }
  rt = load('deal/runtime.js');
  return async function run() {
    const contextId = await issue();
    contexts.set(contextId, {schema:work.context.schema, json:work.context.json});
    try {
      const entry = load(entryId);
      const input = entry.GenerationInput$new({intent:work.intent, context:record(contextType, {id:contextId}),
        capabilities:record(catalogueType, work.contracts), target:config.target,
        clockIntervalMs:config.clockIntervalMs, clockToleranceMs:config.clockToleranceMs});
      return await entry.generate.$f(input);
    } finally {
      contexts.clear(); cache.clear();
    }
  };
};
