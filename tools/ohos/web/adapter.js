"use strict";
(() => {
  const P = globalThis.ArkProtocol;
  let bound = false;
  window.addEventListener('message', event => {
    if (bound || window !== window.top || location.href !== P.BOOTSTRAP) return;
    let init;
    let port;
    try {
      if (event.isTrusted !== true ||
          (event.origin !== '' && event.origin !== 'null' && event.origin !== P.ORIGIN) ||
          (event.source != null && (event.source !== window || event.origin !== P.ORIGIN))) return;
      if (!event.ports || event.ports.length !== 1 || !(event.ports[0] instanceof MessagePort)) return;
      port = event.ports[0];
      if (typeof event.data !== 'string' || event.data.length > 128 || P.byteLength(event.data) > 128) return;
      init = JSON.parse(event.data);
      if (Object.keys(init).sort().join(',') !== 'epoch,kind,v' || init.v !== 1 || init.kind !== 'bind' || !P.integer(init.epoch, 1)) return;
    } catch (_) { return; }
    bound = true;
    const epoch = init.epoch;
    const incoming = new P.Budget(), outgoing = new P.Budget();
    const pending = new Map();
    let nextCapability = 0, operation = 0, serial = 0, outstanding = null, dirty = false;
    let active = true, session, runtime;
    const send = (kind, fields = {}) => {
      const raw = P.encode(Object.assign({v: 1, epoch, kind}, fields));
      outgoing.admit(raw, Date.now());
      port.postMessage(raw);
    };
    const retire = () => {
      if (!active) return;
      active = false;
      if (session) session.dispose();
      for (const request of pending.values()) request.reject({code: 'CLOSED', message: 'Owner retired'});
      pending.clear(); outstanding = null;
      port.close();
    };
    const fail = (detail) => {
      if (!active) return;
      const message = detail && typeof detail === 'object' && detail.message ? detail.message : (detail ? String(detail) : 'Experimental adapter failed closed');
      try { send('error', {id: 0, error: message.slice(0, 256)}); } catch (_) {}
      retire();
    };
    const readSnapshot = () => {
      const source = session.snapshot();
      if (source.length > P.MAX_BYTES || P.byteLength(source) > P.MAX_BYTES) throw Error('Snapshot byte bound');
      return P.checkSnapshot(JSON.parse(source, (_key, value) => {
        if (value && typeof value === 'object' && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, '$kind')) {
          if (value.$kind !== 'class') throw Error('Unexpected nominal metadata');
          const name = String(value.$classname);
          if (name.indexOf('ViewNode') === -1 && name.indexOf('Prop') === -1) throw Error('Unexpected nominal metadata: ' + name);
          delete value.$kind;
          delete value.$classname;
        }
        return value;
      }));
    };
    const publish = () => {
      if (!active || !session) return;
      dirty = true;
      if (outstanding !== null) return;
      const snapshot = readSnapshot();
      dirty = false;
      outstanding = {serial: ++serial, version: snapshot.version};
      send('snapshot', {serial, snapshot});
    };
    function loadFixture() {
      const cache = Object.create(null);
      const factories = globalThis.fixtureFactories;
      const invoke = (module, method, args) => new Promise((resolve, reject) => {
        if (!active || pending.size >= P.MAX_PENDING) {
          reject({code: 'LIMIT', message: 'Capability queue full'}); return;
        }
        const id = ++nextCapability;
        pending.set(id, {resolve, reject});
        try { send('capability', {id, module, method, args}); }
        catch (error) { pending.delete(id); reject(error); }
      });
      if (factories === null || typeof factories !== 'object') throw Error('Missing checked module bundle');
      const hostModules = Object.create(null);
      for (const endpoint of globalThis.dealCapabilityEndpoints) {
        if (Object.prototype.hasOwnProperty.call(factories, endpoint.module + '.js')) {
          throw Error('Capability collides with compiled module');
        }
        const methods = Object.create(null);
        for (const method of endpoint.methods) {
          methods[method] = (...args) => invoke(endpoint.module, method, args).then(table);
        }
        hostModules[endpoint.module] = Object.freeze(methods);
      }
      Object.freeze(hostModules);
      const resolve = (parent, name) => {
        const bare = name.replace(/\.js$/, '');
        if (Object.prototype.hasOwnProperty.call(hostModules, bare)) return bare;
        if (!name.startsWith('./') && !name.startsWith('../')) throw Error('Non-bundle import');
        const parts = parent.split('/'); parts.pop();
        for (const part of name.split('/')) {
          if (!part || part === '.') continue;
          if (part === '..') { if (!parts.length) throw Error('Module escape'); parts.pop(); }
          else parts.push(part);
        }
        const id = parts.join('/');
        const resolvedBare = id.replace(/\.js$/, '');
        if (Object.prototype.hasOwnProperty.call(hostModules, resolvedBare)) return resolvedBare;
        return id.endsWith('.js') ? id : id + '.js';
      };
      const load = id => {
        if (Object.prototype.hasOwnProperty.call(hostModules, id)) return hostModules[id];
        if (Object.prototype.hasOwnProperty.call(cache, id)) return cache[id].exports;
        if (!Object.prototype.hasOwnProperty.call(factories, id)) throw Error('Unknown module');
        const module = {exports: Object.create(null)};
        cache[id] = module;
        const deniedLog = () => { throw Error('Fixture console disabled'); };
        factories[id](name => load(resolve(id, name)), module, module.exports,
          Object.seal({stdout: {write: deniedLog}, stderr: {write: deniedLog}, exitCode: 0}),
          Object.freeze({log: deniedLog, error: deniedLog}));
        return module.exports;
      };
      // JSON reply → DEAL table conversion (mirrors protocol-host record('table', …)).
      const table = value => {
        if (Array.isArray(value)) return value.map(table);
        if (value !== null && typeof value === 'object') {
          return load('deal/runtime.js').makeTable(Object.fromEntries(Object.entries(value).map(([k, v]) => [k, table(v)])));
        }
        return value;
      };
      return {entry: load('experience_entry.js'), rt: load('deal/runtime.js')};
    }
    port.onmessage = event => {
      if (!active) return;
      try {
        const m = P.decode(event.data, 'host');
        if (m.epoch !== epoch) throw Error('Epoch mismatch');
        incoming.admit(event.data, Date.now());
        if (m.kind === 'dispose') { session.dispose(); send('disposed'); retire(); return; }
        if (m.kind === 'published') {
          if (!outstanding || m.serial !== outstanding.serial || m.version !== outstanding.version) throw Error('Publication mismatch');
          outstanding = null;
          if (dirty) publish();
        } else if (m.kind === 'reply') {
          const request = pending.get(m.id);
          if (!request) throw Error('Uncorrelated reply');
          pending.delete(m.id);
          if (m.ok) request.resolve(m.value);
          else request.reject(loadFixtureError(m.error));
        } else if (m.kind === 'action' || m.kind === 'observe') {
          if (m.id <= operation) throw Error('Replayed operation');
          operation = m.id;
          try {
            if (m.kind === 'action') {
              if (outstanding || readSnapshot().version !== m.version) throw Error('Stale/unpublished action');
              session.dispatch(m.slot, m.payload);
            }
            send('accepted', {id: m.id});
            publish();
          } catch (_) { send('error', {id: m.id, error: 'Session operation rejected'}); }
        }
      } catch (_) { fail(); }
    };
    const loadFixtureError = message => runtime.errorValue('MOCK_FAILED', message);
    port.onmessageerror = fail;
    port.start();
    window.addEventListener('pagehide', retire, {once: true});
    window.addEventListener('error', fail);
    window.addEventListener('unhandledrejection', fail);
    try {
      const {entry, rt} = loadFixture();
      runtime = rt;
      const schedule = (invoke, complete, failure, exited) => {
        // The action correlation is the operation id of the action whose effect
        // this producer is scheduling; session.dispatch runs synchronously so
        // `operation` is still the dispatching action's id at this point.
        const actionId = operation;
        const finish = () => { exited(); if (active) { send('effect', {phase: 'exited', actionId}); publish(); } };
        try {
          Promise.resolve(invoke()).then(value => {
            complete(value);
            if (active) { send('effect', {phase: 'completed', actionId}); publish(); }
          }).catch(error => {
            failure(error);
            if (active) { send('effect', {phase: 'failed', actionId}); publish(); }
          }).finally(finish).catch(fail);
        } catch (error) {
          try { failure(error); if (active) send('effect', {phase: 'failed', actionId}); }
          finally { finish(); }
        }
      };
      session = createDealUiSession(entry, rt, null, schedule);
      send('ready'); publish();
    } catch (error) { fail(error); }
  });
})();
