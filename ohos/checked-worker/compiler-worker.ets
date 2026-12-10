// Consumer-owned Stage worker entry for the DEAL compile lane.
//
// This is the thin, maintained adapter an application places at its own Stage
// module path (formerly `entry/ets/workers/compiler-worker.ets`). It owns no
// compiler implementation: the packaged `compileCandidateWire` remains the
// legacy admission lane and the candidate-packaged `compileCheckedWorkerRequest`
// is the private compile-only lane. The two are selected by the request's
// explicit `checked` flag, never by a fallback.
//
// Legacy request: { reqId, deal, dealui, assets } -> compileCandidateWire.
// Checked request: the same fields plus `checked: true`; `assets` is the
// immutable checked input document built by the host, not getCompileAssets().
//
// Replies mirror the historical worker shape:
//   { reqId, resultJson, workStartNs, workEndNs, workMs }
// or
//   { reqId, workStartNs, workEndNs, workMs, error }
//
// Timing, request correlation, queueing, cancellation and pending-request
// ownership stay with the framework host; this entry only runs one job and
// posts one reply. A checked request is never forwarded to the legacy lane.
import worker, { MessageEvents } from '@ohos.worker';
import systemDateTime from '@ohos.systemDateTime';
import { compileCandidateWire, compileCheckedWorkerRequest } from 'embedding';

const parentPort = worker.workerPort;

function uptime(): number {
  try {
    return systemDateTime.getUptime(systemDateTime.TimeType.ACTIVE, true);
  } catch (_) {
    return -1;
  }
}

parentPort.onmessage = (event: MessageEvents): void => {
  let reqId = '';
  let workStartNs = -1;
  let workEndNs = -1;
  const receivedAt = Date.now();
  try {
    const text = String(event.data);
    const request = JSON.parse(text) as Record<string, Object | null>;
    const id = request['reqId'];
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error('Missing or invalid compile worker request id');
    }
    reqId = id;
    const deal = request['deal'];
    const dealui = request['dealui'];
    const assets = request['assets'];
    const checked = request['checked'];
    if (typeof deal !== 'string' || deal.length === 0 || typeof dealui !== 'string'
        || typeof assets !== 'string') {
      throw new Error('Expected DEAL, Deal UI and compile assets strings');
    }
    let resultJson = '';
    workStartNs = uptime();
    try {
      if (checked === true) {
        const reply = compileCheckedWorkerRequest(JSON.stringify({
          reqId: reqId, deal: deal, dealui: dealui, assets: assets
        }));
        const envelope = JSON.parse(reply) as Record<string, Object | null>;
        const result = envelope['resultJson'];
        if (typeof result !== 'string') {
          throw new Error('Checked compile worker reply has no resultJson');
        }
        resultJson = result;
      } else if (checked === undefined) {
        resultJson = compileCandidateWire(deal, dealui, assets);
      } else {
        // A present-but-unsupported flag must not silently take either lane.
        throw new Error('Unsupported checked compile flag');
      }
    } finally {
      workEndNs = uptime();
    }
    parentPort.postMessage(JSON.stringify({ reqId: reqId, resultJson: resultJson,
      workStartNs: workStartNs, workEndNs: workEndNs, workMs: Date.now() - receivedAt }));
  } catch (error) {
    parentPort.postMessage(JSON.stringify({
      reqId: reqId, workStartNs: workStartNs, workEndNs: workEndNs, workMs: Date.now() - receivedAt,
      error: error instanceof Error ? error.message : String(error)
    }));
  }
};
