"use strict";
// Candidate-only transport. No capability broker, storage, Session, or policy.
(() => {
  let bound = false;
  const maximum = 256 * 1024;
  const encoder = new TextEncoder();
  const bounded = text => typeof text === 'string' && text.length <= maximum && encoder.encode(text).length <= maximum;
  window.addEventListener('message', event => {
    if (bound || window !== window.top || location.href !== 'https://deal-arkweb.invalid/bootstrap.html') return;
    if (event.isTrusted !== true || (event.origin !== '' && event.origin !== 'null' && event.origin !== location.origin) ||
        (event.source != null && (event.source !== window || event.origin !== location.origin))) return;
    if (!event.ports || event.ports.length !== 1 || !(event.ports[0] instanceof MessagePort) ||
        typeof event.data !== 'string' || event.data.length > 128) return;
    let init;
    try { init = JSON.parse(event.data); } catch (_) { return; }
    if (Object.keys(init).sort().join(',') !== 'epoch,kind,v' || init.v !== 1 || init.kind !== 'bind' ||
        !Number.isSafeInteger(init.epoch) || init.epoch <= 0) return;
    bound = true;
    const port = event.ports[0], epoch = init.epoch;
    const post = port.postMessage.bind(port);
    const stringify = JSON.stringify, parse = JSON.parse;
    let sequence = 0, active = true;
    function send(kind, id, report) {
      const raw = stringify({v:1, epoch, kind, id, report});
      if (!bounded(raw)) throw Error('Checking transfer limit');
      post(raw);
    }
    port.onmessage = event => {
      if (!active) return;
      try {
        if (!bounded(event.data)) throw Error('Checking request limit');
        const m = parse(event.data);
        if (m.v !== 1 || m.epoch !== epoch || m.kind !== 'step' || m.id !== sequence + 1 ||
            !Number.isSafeInteger(m.index) || m.index < 0 || typeof m.payload !== 'string' ||
            (sequence === 0 ? m.operation !== 'start' : !['handler','event'].includes(m.operation))) throw Error('Checking request mismatch');
        sequence = m.id;
        if (m.operation === 'start') openChecking(checkingFactories, 'experience_entry.js', null, 'experience.js', null);
        const report = checkingStep(m.operation, m.index, parse(m.payload));
        if (!bounded(report)) throw Error('Checking report limit');
        send('result', sequence, report);
      } catch (_) {
        active = false;
        try { send('failed', sequence, ''); } finally { port.close(); }
      }
    };
    send('ready', 0, '');
  });
})();
