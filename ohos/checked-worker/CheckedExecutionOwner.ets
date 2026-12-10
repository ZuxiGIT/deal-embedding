import webview from '@ohos.web.webview';
import util from '@ohos.util';
import { RestrictedOwner } from './ExecutionWeb';
import { CheckedStagedCandidate } from './CheckedCandidateStage';
import { wireByteLength } from './CompileWorkerWire';

// Private candidate-only resources. The fixed slots reuse ResourceGate's exact
// inventory; none of the live protocol/session/adapter scripts are loaded.
export const CHECKING_ASSETS: ReadonlyArray<string> = ['bootstrap.html', 'sandbox.js', 'checkpoint.js',
  'persisted-copy.js', 'text-pattern.js', 'renderer-admission.js', 'checking-session.js', 'checking-adapter.js'];
const MAX_RESOURCES: number = 8 * 1024 * 1024;
const MAX_MESSAGE: number = 256 * 1024;
const MAX_TRANSFER: number = 64 * 1024 * 1024;
const MAX_STEPS: number = 8192;

function bounded(text: string, limit: number): boolean {
  return text.length <= limit && wireByteLength(text) <= limit;
}

function checkingResources(candidate: CheckedStagedCandidate, assets: ReadonlyMap<string, string>): Map<string, ArrayBuffer> {
  let total = 0;
  for (const name of CHECKING_ASSETS) {
    const value = assets.get(name);
    if (value === undefined || value.length === 0 || !bounded(value, MAX_RESOURCES)) throw new Error('Missing or oversized checking asset: ' + name);
    total += wireByteLength(value);
  }
  if (!bounded(candidate.bundleJson, MAX_RESOURCES) || !bounded(candidate.rendererScript, MAX_RESOURCES) ||
      total + wireByteLength(candidate.bundleJson) + wireByteLength(candidate.rendererScript) > MAX_RESOURCES) {
    throw new Error('Checking resource bound exceeded');
  }
  const modules = JSON.parse(candidate.bundleJson) as Record<string, string>;
  // Same factory convention as Android SandboxBundle. This is compiler output
  // in a served external script, never application evaluation in native JSVM.
  let fixture = 'const checkingFactories = Object.create(null);\n';
  for (const name of Object.keys(modules).sort()) {
    fixture += 'checkingFactories[' + JSON.stringify(name) + '] = function(require,module,exports,process,console) {\n' + modules[name] + '\n};\n';
  }
  const scripts = new Map<string, string>();
  scripts.set('bootstrap.html', assets.get('bootstrap.html')!);
  scripts.set('protocol.js', assets.get('sandbox.js')! + '\n' + assets.get('checkpoint.js')!);
  scripts.set('session.js', assets.get('persisted-copy.js')! + '\n' + assets.get('text-pattern.js')! + '\n' +
    assets.get('renderer-admission.js')! + '\n' + assets.get('checking-session.js')! + '\n' + candidate.rendererScript);
  scripts.set('fixture.js', fixture);
  scripts.set('adapter.js', assets.get('checking-adapter.js')!);
  const resources = new Map<string, ArrayBuffer>();
  total = 0;
  scripts.forEach((text: string, name: string) => {
    const bytes = new util.TextEncoder().encodeInto(text);
    total += bytes.byteLength;
    if (total > MAX_RESOURCES) throw new Error('Checking resource bound exceeded');
    resources.set(name, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  });
  return resources;
}

// Invoke before creating any Web components in the test consumer. The getter
// must agree, not merely a successful setter return. This is configuration
// evidence, not measured memory containment or proof of a distinct process.
export function configureCheckingRenderer(): void {
  webview.WebviewController.setRenderProcessMode(webview.RenderProcessMode.MULTIPLE);
  requireMultiple();
}
function requireMultiple(): void {
  if (webview.WebviewController.getRenderProcessMode() !== webview.RenderProcessMode.MULTIPLE) {
    throw new Error('Checking requires MULTIPLE renderer processes');
  }
}

class StepRequest {
  readonly id: number;
  readonly raw: string;
  readonly resolve: (report: string) => void;
  readonly reject: (error: Error) => void;
  constructor(id: number, raw: string, resolve: (report: string) => void, reject: (error: Error) => void) {
    this.id = id;
    this.raw = raw;
    this.resolve = resolve;
    this.reject = reject;
  }
}
interface CheckingMessage {
  v: number;
  epoch: number;
  kind: string;
  id: number;
  report: string;
}
interface CheckingReport {
  ok: boolean;
  diagnostics: string;
  tree: string;
  handlers: number;
  providerCalls: number;
}

// One disposable owner for the issued candidate. This is not a NativeOwner and
// cannot be retained in the live Session map. No public controller API uses it.
export class CheckedExecutionOwner extends RestrictedOwner {
  readonly candidateId: string;
  private ready: boolean = false;
  private sequence: number = 0;
  private transferred: number = 0;
  private pending: StepRequest | null = null;
  private timer: number = -1;
  private lifetime: number = -1;
  private cleanupTimer: number = -1;
  private failure: string = '';
  private settling: boolean = false;
  private exitWait: (() => void) | null = null;
  private exitReject: ((error: Error) => void) | null = null;
  private disposalWait: (() => void) | null = null;
  private disposalTimer: number = -1;

  constructor(epoch: number, candidate: CheckedStagedCandidate, assets: ReadonlyMap<string, string>, status: (message: string) => void) {
    super(epoch, checkingResources(candidate, assets), status);
    requireMultiple();
    this.candidateId = candidate.candidateId;
    this.timer = setTimeout(() => this.stop('Checking startup deadline'), 5000);
    this.lifetime = setTimeout(() => this.stop('Checking lifetime deadline'), 60000);
  }

  step(candidateId: string, operation: string, index: number, payload: string): Promise<string> {
    if (!this.live || this.pending !== null || candidateId !== this.candidateId || !Number.isSafeInteger(index) || index < 0 ||
        (this.sequence === 0 ? operation !== 'start' : operation !== 'handler' && operation !== 'event')) {
      return Promise.reject(new Error('Unissued checking step'));
    }
    if (this.sequence >= MAX_STEPS || payload.length > MAX_MESSAGE) {
      this.stop('Checking request bound exceeded');
      return Promise.reject(new Error('Checking request bound exceeded'));
    }
    const id = ++this.sequence;
    const raw = JSON.stringify({ v: 1, epoch: this.epoch, kind: 'step', id: id, operation: operation, index: index, payload: payload });
    if (!this.admitTransfer(raw)) {
      this.stop('Checking request bound exceeded');
      return Promise.reject(new Error('Checking request bound exceeded'));
    }
    return new Promise<string>((resolve, reject) => {
      this.pending = new StepRequest(id, raw, resolve, reject);
      if (this.ready) this.dispatchStep();
    });
  }

  private dispatchStep(): void {
    const request = this.pending;
    if (request === null) return;
    this.timer = setTimeout(() => this.stop('Checking step deadline'), 5000);
    try { this.send(request.raw); } catch (_) { this.stop('Checking transport failed'); }
  }

  private admitTransfer(raw: string): boolean {
    if (raw.length > MAX_MESSAGE) return false;
    const bytes = wireByteLength(raw);
    if (bytes > MAX_MESSAGE || this.transferred + bytes > MAX_TRANSFER) return false;
    this.transferred += bytes;
    return true;
  }

  protected received(raw: webview.WebMessage): void {
    if (!this.live) return;
    try {
      if (typeof raw !== 'string' || !this.admitTransfer(raw)) throw new Error('Checking transfer bound');
      const m = JSON.parse(raw) as CheckingMessage;
      if (m.v !== 1 || m.epoch !== this.epoch) throw new Error('Checking correlation mismatch');
      if (!this.ready && m.kind === 'ready' && m.id === 0 && m.report === '') {
        requireMultiple();
        this.ready = true;
        clearTimeout(this.timer);
        this.dispatchStep();
        return;
      }
      const request = this.pending;
      if (!this.ready || request === null || m.kind !== 'result' || m.id !== request.id || typeof m.report !== 'string') {
        throw new Error('Checking reply mismatch');
      }
      const report = JSON.parse(m.report) as CheckingReport;
      if (typeof report.ok !== 'boolean' || typeof report.diagnostics !== 'string' || typeof report.tree !== 'string' ||
          !Number.isSafeInteger(report.handlers) || report.handlers < 0 || !Number.isSafeInteger(report.providerCalls) ||
          report.providerCalls < 0 || (!report.ok && report.diagnostics === '')) throw new Error('Checking report malformed');
      clearTimeout(this.timer);
      this.pending = null;
      request.resolve(m.report);
    } catch (_) { this.stop('Checking reply or transport failed'); }
  }

  // Faults request termination while the Web component still exists. An exit
  // callback remains observable after the port and resource inventory retire.
  close(reason: string): void {
    super.close(reason);
    this.requestTermination(reason);
  }

  protected requestTermination(reason: string): void {
    // Candidate stop() and close() both reach this hook. Keep its single
    // request and independent exit deadline; do not retry in the same stop.
    if (this.exitObserved || this.terminationRequested) return;
    try { requireMultiple(); }
    catch (_) {
      this.status('Checking renderer configuration unavailable; termination withheld');
      return;
    }
    super.requestTermination(reason);
  }

  protected closed(reason: string): void {
    clearTimeout(this.timer);
    clearTimeout(this.lifetime);
    if (!this.settling) this.failure = reason;
    const request = this.pending;
    this.pending = null;
    if (request !== null) request.reject(new Error(reason));
  }

  // Keep the component mounted until this settles. A successful termination
  // request alone is never cleanup evidence. Then remove the component and
  // await waitDisposed(), even if retirement rejected. A failed lane must not
  // schedule another checking owner.
  retire(candidateId: string, abandonPending: boolean = false): Promise<void> {
    if (candidateId !== this.candidateId || this.settling) return Promise.reject(new Error('Unissued checking retirement'));
    this.settling = true;
    // Request disposal may deliberately cancel an in-flight step. The step
    // still rejects, and the same exit/disposal evidence is required.
    if (!abandonPending && this.pending !== null && this.failure === '') this.failure = 'Checking retired with a pending step';
    return new Promise<void>((resolve, reject) => {
      this.exitWait = resolve;
      this.exitReject = reject;
      this.cleanupTimer = setTimeout(() => this.completeExit(false), 5000);
      this.stop('Checking retired');
      if (this.exitObserved) this.completeExit(true);
    });
  }

  exited(reason: number): void {
    if (this.exitObserved) return;
    if (this.failure === '' && this.settling && (!this.terminationRequested || reason !== RenderExitReason.ProcessWasKilled)) {
      this.failure = 'Checking renderer exited unexpectedly; reason=' + reason;
    }
    super.exited(reason);
    this.completeExit(true);
  }

  // Call after requesting removal from the consumer's component tree.
  waitDisposed(): Promise<void> {
    if (!this.settling || this.disposalWait !== null) return Promise.reject(new Error('Unissued checking disposal'));
    if (this.componentDisposed) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.disposalWait = resolve;
      this.disposalTimer = setTimeout(() => {
        this.disposalWait = null;
        reject(new Error('CLEANUP: Web component disposal not observed'));
      }, 5000);
    });
  }

  disposed(): void {
    super.disposed();
    const resolve = this.disposalWait;
    this.disposalWait = null;
    clearTimeout(this.disposalTimer);
    if (resolve !== null) resolve();
  }

  private completeExit(observed: boolean): void {
    const resolve = this.exitWait;
    const reject = this.exitReject;
    if (resolve === null || reject === null) return;
    this.exitWait = null;
    this.exitReject = null;
    clearTimeout(this.cleanupTimer);
    const cleanup = !observed ? 'CLEANUP: renderer exit not observed' :
      this.portCloseFailed ? 'CLEANUP: host port close failed; renderer exit observed' : '';
    if (cleanup !== '') reject(new Error(this.failure === '' ? cleanup : this.failure + '; ' + cleanup));
    else if (this.failure !== '') reject(new Error(this.failure + '; renderer exit observed'));
    else resolve();
  }
}
