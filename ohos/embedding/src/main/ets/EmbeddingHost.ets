import jsvmhost from 'libjsvmhost.so';
import util from '@ohos.util';
import worker, { MessageEvents, ErrorEvent } from '@ohos.worker';
import { NativeOwner } from './ExecutionWeb';
import { capabilityEndpoints, RESOURCE_NAMES, Snapshot } from './Protocol';
import { Delivery, SessionSnapshot, SessionUpdate } from './OhosEmbedding';
import { boundDiagnosticReport } from './CompileWorkerWire';

import { GenerationTransport, GenerationHandler } from './GenerationTransport';

interface CompiledResult {
  fixtureJs: string | null;
}

class StdEntry {
  js: string;
  decl: string;

  constructor(js: string, decl: string) {
    this.js = js;
    this.decl = decl;
  }
}

interface CompileAssets {
  runtime: string;
  pack: string;
  std: Record<string, StdEntry>;
  framework: Record<string, string>;
  hostDecls: Record<string, string>;
}

interface LocalCheckedSettlement {
  resolve: (resultJson: string) => void;
  reject: (error: Error) => void;
}

// Internal handle used by the candidate-only host. Both local and mechanism
// requests use the same pool; a local settlement never goes to the native pump.
export interface CheckedCompileJob {
  result: Promise<string>;
  cancel: () => void;
}

class PendingCompile {
  opId: number;
  deal: string;
  dealui: string;
  generationId: string;
  compileOnly: boolean;
  assetsJson: string;
  queuedAt: number;
  startMs: number = 0;
  worker: number = -1;
  timer: number = -1;
  localChecked: LocalCheckedSettlement | undefined;
  cancelled: boolean = false;

  constructor(opId: number, deal: string, dealui: string, generationId: string,
              compileOnly: boolean, assetsJson: string, localChecked: LocalCheckedSettlement | undefined) {
    this.localChecked = localChecked;
    this.opId = opId;
    this.deal = deal;
    this.dealui = dealui;
    this.generationId = generationId;
    this.compileOnly = compileOnly;
    this.assetsJson = assetsJson;
    this.queuedAt = Date.now();
  }
}

class OperationTiming {
  phase: string;
  workMs: number;
  queueMs: number;
  worker: number;

  constructor(phase: string, workMs: number, queueMs: number = 0, worker: number = 0) {
    this.phase = phase;
    this.workMs = workMs;
    this.queueMs = queueMs;
    this.worker = worker;
  }
}

class CheckerReply {
  accepted: boolean;
  candidateId: string;
  diagnostics: string;

  constructor(accepted: boolean, candidateId: string, diagnostics: string) {
    this.accepted = accepted;
    this.candidateId = candidateId;
    this.diagnostics = diagnostics;
  }
}

interface MechanismOp {
  id: number;
  module: string;
  function: string;
  args: Object[];
  generationId?: string;
}

interface IdRef {
  id: string;
}

class MechanismErrorWire {
  code: string;
  message: string;

  constructor(code: string, message: string) {
    this.code = code;
    this.message = message;
  }
}

class MechanismReplyWire {
  id: number;
  ok: boolean;
  value: Object | null;
  error: MechanismErrorWire | null;
  timing: OperationTiming | null;

  constructor(id: number, ok: boolean, value: Object | null, error: MechanismErrorWire | null, timing: OperationTiming | null) {
    this.id = id;
    this.ok = ok;
    this.value = value;
    this.error = error;
    this.timing = timing;
  }
}

class SessionResultWire {
  id: string;
  trace: string;

  constructor(id: string, trace: string) {
    this.id = id;
    this.trace = trace;
  }
}

class SessionEntry {
  owner: NativeOwner;
  delivery: Delivery;

  constructor(owner: NativeOwner, delivery: Delivery) {
    this.owner = owner;
    this.delivery = delivery;
  }
}

// ArkTS embedding mechanism host: owns real ArkWeb sessions (one NativeOwner
// per session) and services the controller's session mechanism ops (run/next/
// dispatch/published/close). Registered with the native pump via
// jsvmhost.registerEmbedding; results flow back through deliverMechanism.
export class EmbeddingHost {
  private resources: Map<string, ArrayBuffer>;
  private sessions: Map<string, SessionEntry> = new Map();
  private readonly generation: GenerationHandler;
  private compilerWorkerPath: string;
  private sequence: number = 0;
  private epoch: number = 0;
  private secret: string = 'ohos-embedding';
  public onOwnerAdded: (owner: NativeOwner) => void = () => {};
  public debugMetrics: boolean = false;
  private operationTimings: Map<number, OperationTiming> = new Map();
  public onOwnerRemoved: (owner: NativeOwner) => void = () => {};
  public onSnapshot: (owner: NativeOwner, snapshot: Snapshot, serial: number) => void = () => {};
  public onFault: (owner: NativeOwner, reason: string) => void = () => {};
  public onEffect: (owner: NativeOwner, phase: string, actionId: number) => void = () => {};
  public status: string = '';

  constructor(resources: Map<string, ArrayBuffer>, gateway: GenerationTransport, compilerWorkerPath: string) {
    for (const name of RESOURCE_NAMES) {
      if (!resources.has(name) || resources.get(name)!.byteLength === 0) throw new Error('Missing runtime resource: ' + name);
    }
    if (resources.size !== RESOURCE_NAMES.length) throw new Error('Unexpected runtime resource');
    if (compilerWorkerPath.length === 0) throw new Error('Missing compiler worker path');
    this.resources = resources;
    this.generation = new GenerationHandler(gateway, () => util.generateRandomUUID(),
      (owner: string, ticket: string, json: string): boolean => jsvmhost.deliverGeneration(owner, ticket, json));
    this.compilerWorkerPath = compilerWorkerPath;
  }

  register(): void {
    if (!jsvmhost.registerGeneration((owner: string, ticket: string, opJson: string) => {
      this.generation.handle(owner, ticket, opJson).catch(() => {
        try {
          jsvmhost.deliverGeneration(owner, ticket, '{"ok":false,"error":{"code":"HOST_FAILED","message":"Generation handler settlement failed"}}');
        } catch (_) { console.error('Generation native settlement unavailable'); }
      });
    })) throw new Error('Generation handler already registered or unavailable');
    jsvmhost.registerEmbedding((opJson: string) => {
      this.handleOp(opJson);
    });
    this.startCompilePool();
  }

  // The compile worker pool: dedicated threads running the DEAL compile lane
  // off the UI thread. Requests are dispatched to idle workers with a reqId
  // correlation; replies land through onCompileReply. Each request carries a
  // timeout (under the native host's 120s wait) and a crashed worker is
  // respawned in place.
  private compileWorkers: worker.ThreadWorker[] = [];
  private compileRoundRobin: number = 0;
  private compileActive: string[] = [];
  private compileQueue: string[] = [];
  private compileSeq: number = 0;
  private compilePending: Map<string, PendingCompile> = new Map();
  public static readonly COMPILE_POOL_SIZE: number = 3;
  private static readonly COMPILE_TIMEOUT_MS: number = 100000;

  private startCompilePool(): void {
    for (let i = 0; i < EmbeddingHost.COMPILE_POOL_SIZE; i++) {
      this.compileActive.push('');
      this.compileWorkers.push(this.spawnCompileWorker(i));
    }
  }

  private spawnCompileWorker(idx: number): worker.ThreadWorker {
    const w = new worker.ThreadWorker(this.compilerWorkerPath);
    w.onmessage = (event: MessageEvents): void => {
      if (this.compileWorkers[idx] !== w) return;
      this.onCompileReply(String(event.data));
    };
    w.onAllErrors = (err: ErrorEvent): void => {
      if (this.compileWorkers[idx] !== w || this.compileActive[idx] === 'unavailable') return;
      console.info('DEAL_WORKER pool[' + String(idx) + '] error: ' + err.message + ' respawning');
      const reqId = this.compileActive[idx];
      if (reqId !== '') this.rejectCompile(reqId, err.message);
      this.replaceCompileWorker(idx);
      this.dispatchCompiles();
    };
    return w;
  }

  private postCompile(opId: number, deal: string, dealui: string, generationId: string): void {
    this.enqueueCompile(opId, deal, dealui, generationId, '', false);
  }

  // The single pool owner for both the legacy admission lane and the private
  // compile-only lane. A compile-only request carries its caller-supplied,
  // immutable assets document and never reaches storeCompiled/finishChecker.
  protected enqueueCompile(opId: number, deal: string, dealui: string, generationId: string,
                           assetsJson: string, compileOnly: boolean): void {
    this.queueCompile(new PendingCompile(opId, deal, dealui, generationId, compileOnly, assetsJson, undefined));
  }

  protected enqueueLocalCheckedCompile(deal: string, dealui: string, assetsJson: string): CheckedCompileJob {
    let reqId: string = '';
    const result = new Promise<string>((resolve, reject) => {
      reqId = this.queueCompile(new PendingCompile(0, deal, dealui, '', true, assetsJson,
        { resolve: resolve, reject: reject }));
    });
    return { result: result, cancel: () => { this.cancelLocalCheckedCompile(reqId); } };
  }

  private queueCompile(pending: PendingCompile): string {
    const reqId = 'c' + (++this.compileSeq).toString();
    this.compilePending.set(reqId, pending);
    this.compileQueue.push(reqId);
    pending.timer = setTimeout(() => { this.compileTimeout(reqId); }, EmbeddingHost.COMPILE_TIMEOUT_MS);
    this.dispatchCompiles();
    return reqId;
  }

  private cancelLocalCheckedCompile(reqId: string): void {
    const pending = this.compilePending.get(reqId);
    if (pending === undefined || pending.cancelled) return;
    const local = pending.localChecked;
    if (local === undefined) return;
    pending.cancelled = true;
    pending.localChecked = undefined;
    pending.deal = '';
    pending.dealui = '';
    pending.assetsJson = '';
    // Worker cancellation isn't available per message. A running job keeps its
    // slot and deadline, but has no receiver; a still-queued job can be removed.
    if (pending.worker < 0) {
      const slot = this.compileQueue.indexOf(reqId);
      if (slot >= 0) this.compileQueue.splice(slot, 1);
      this.compilePending.delete(reqId);
      clearTimeout(pending.timer);
    }
    local.reject(new Error('Checked compile cancelled'));
  }

  private dispatchCompiles(): void {
    while (this.compileQueue.length > 0) {
      let workerIndex = -1;
      for (let offset = 0; offset < this.compileWorkers.length; offset++) {
        const index = (this.compileRoundRobin + offset) % this.compileWorkers.length;
        if (this.compileActive[index] === '') { workerIndex = index; break; }
      }
      if (workerIndex < 0) {
        if (!this.compileActive.some((id: string) => id !== '' && id !== 'unavailable')) {
          while (this.compileQueue.length > 0) {
            const waiting = this.compileQueue.shift();
            if (waiting !== undefined) this.rejectCompile(waiting, 'ArkTS compile worker pool unavailable');
          }
        }
        return;
      }
      const reqId = this.compileQueue.shift();
      if (reqId === undefined) return;
      const pending = this.compilePending.get(reqId);
      if (pending === undefined) continue;
      let payload = '';
      try {
        let assetsJson = pending.assetsJson;
        if (assetsJson === '') assetsJson = jsvmhost.getCompileAssets();
        const request: Record<string, Object | null> = {};
        request['reqId'] = reqId;
        request['deal'] = pending.deal;
        request['dealui'] = pending.dealui;
        request['assets'] = assetsJson;
        if (pending.compileOnly) request['checked'] = true;
        payload = JSON.stringify(request);
      } catch (error) {
        this.rejectCompile(reqId, error instanceof Error ? error.message : 'Compile assets unavailable');
        continue;
      }
      pending.worker = workerIndex;
      pending.startMs = Date.now();
      this.compileActive[workerIndex] = reqId;
      this.compileRoundRobin = (workerIndex + 1) % this.compileWorkers.length;
      console.info('DEAL_COMPILE_START ' + JSON.stringify({ requestId: reqId,
        generationId: pending.generationId, worker: workerIndex + 1, poolSize: this.compileWorkers.length,
        active: this.compileActive.filter((id: string) => id !== '' && id !== 'unavailable').length,
        queued: this.compileQueue.length, queueMs: pending.startMs - pending.queuedAt }));
      try {
        this.compileWorkers[workerIndex].postMessage(payload);
      } catch (error) {
        this.rejectCompile(reqId, error instanceof Error ? error.message : 'Compile dispatch failed');
        this.replaceCompileWorker(workerIndex);
      }
    }
  }

  private rejectCompile(reqId: string, message: string): void {
    const pending = this.compilePending.get(reqId);
    if (pending === undefined) return;
    this.compilePending.delete(reqId);
    clearTimeout(pending.timer);
    if (pending.worker >= 0 && this.compileActive[pending.worker] === reqId) {
      this.compileActive[pending.worker] = '';
    }
    console.info('DEAL_COMPILE_FAILED ' + JSON.stringify({ requestId: reqId,
      generationId: pending.generationId, message: message.slice(0, 600) }));
    if (pending.cancelled) return;
    const local = pending.localChecked;
    if (local !== undefined) local.reject(new Error(message));
    else this.reply(pending.opId, false, null, 'GENERATION_FAILED', message.slice(0, 600));
  }

  private replaceCompileWorker(idx: number): void {
    // Keep failed slots out of scheduling even if replacement itself fails.
    this.compileActive[idx] = 'unavailable';
    try { this.compileWorkers[idx].terminate(); }
    catch (error) { console.info('DEAL_WORKER termination failed: ' + String(error)); }
    try {
      this.compileWorkers[idx] = this.spawnCompileWorker(idx);
      this.compileActive[idx] = '';
    } catch (error) {
      console.info('DEAL_WORKER replacement failed: ' + String(error));
    }
  }

  private compileTimeout(reqId: string): void {
    const pending = this.compilePending.get(reqId);
    if (pending === undefined) return;
    this.rejectCompile(reqId, 'ArkTS compile lane timeout');
    if (pending.worker >= 0) this.replaceCompileWorker(pending.worker);
    this.dispatchCompiles();
  }

  private onCompileReply(data: string): void {
    let msg: Record<string, string>;
    try {
      msg = JSON.parse(data) as Record<string, string>;
    } catch (_) {
      return;
    }
    const reqId = msg['reqId'] as string;
    const pending = this.compilePending.get(reqId);
    if (pending === undefined) return;
    this.compilePending.delete(reqId);
    clearTimeout(pending.timer);
    this.compileActive[pending.worker] = '';
    const reportedMs = Number(msg['workMs']);
    const workStartNs = Number(msg['workStartNs']);
    const workEndNs = Number(msg['workEndNs']);
    const hasInterval = Number.isSafeInteger(workStartNs) && Number.isSafeInteger(workEndNs)
      && workStartNs >= 0 && workEndNs >= workStartNs;
    const workMs = hasInterval ? Math.round((workEndNs - workStartNs) / 1000000)
      : Number.isFinite(reportedMs) ? reportedMs : Date.now() - pending.startMs;
    const queueMs = pending.startMs - pending.queuedAt;
    if (pending.localChecked === undefined && !pending.cancelled) {
      this.operationTimings.set(pending.opId, new OperationTiming('compile', workMs, queueMs, pending.worker + 1));
    }
    console.info('DEAL_COMPILE_END ' + JSON.stringify({ requestId: reqId,
      generationId: pending.generationId, worker: pending.worker + 1, workMs: workMs, queueMs: queueMs,
      workStartNs: hasInterval ? workStartNs : null, workEndNs: hasInterval ? workEndNs : null }));
    this.dispatchCompiles();
    if (pending.cancelled) return;
    const local = pending.localChecked;
    if (local !== undefined) {
      const raw = msg['resultJson'];
      const failure = msg['error'];
      if (failure !== undefined) local.reject(new Error(String(failure)));
      else if (typeof raw !== 'string') local.reject(new Error('Compile worker malformed reply'));
      else local.resolve(raw); // CheckedCandidateStage validates the raw bounded result.
      return;
    }
    const error = msg['error'];
    if (error !== undefined) {
      console.info('DEAL_COMPILE worker failed: ' + error);
      this.reply(pending.opId, false, null, 'GENERATION_FAILED',
        error as string);
      return;
    }
    let envelope: Record<string, Object>;
    try {
      envelope = JSON.parse(msg['resultJson'] as string) as Record<string, Object>;
    } catch (_) {
      this.reply(pending.opId, false, null, 'GENERATION_FAILED', 'Compile worker malformed reply');
      return;
    }
    if (pending.compileOnly) {
      this.finishCompileOnly(pending, envelope);
      return;
    }
    const stage = envelope['stage'] as string;
    this.finishChecker(pending, stage, envelope);
  }

  // Compilation-only settlement: the checked worker result is delivered as an
  // opaque bounded envelope. It is never stored, admitted, mounted or treated
  // as CheckerReply success. The existing request/timer/worker bookkeeping above
  // is the same one the legacy admission lane uses.
  private finishCompileOnly(pending: PendingCompile, envelope: Record<string, Object>): void {
    try {
      const stage = envelope['stage'];
      if (typeof stage !== 'string') throw new Error('Checked compile worker reply has no stage');
      if (stage !== 'checked-artifacts' && stage !== 'checked-source-rejected'
        && stage !== 'checked-project-rejected' && stage !== 'checked-compiler-failed'
        && stage !== 'checked-refused') {
        throw new Error('Unknown checked compile worker stage');
      }
      this.reply(pending.opId, true, envelope, '', '');
    } catch (error) {
      this.reply(pending.opId, false, null, 'GENERATION_FAILED',
        error instanceof Error ? error.message : String(error));
    }
  }

  private finishChecker(pending: PendingCompile, stage: string,
                        envelope: Record<string, Object>): void {
    try {
      const outerError = envelope['internalError'];
      if (outerError !== null && outerError !== undefined) throw new Error(String(outerError));
      if (stage === 'gate-rejected' || stage === 'ui-failed') {
        const report: Record<string, Object | null> = {};
        report['diagnostics'] = envelope['diagnostics'];
        const metadata = ['truncated', 'omittedCount', 'omittedAtLeast', 'truncationReason'];
        for (let i = 0; i < metadata.length; i++) {
          if (envelope[metadata[i]] !== undefined) report[metadata[i]] = envelope[metadata[i]];
        }
        const bounded = boundDiagnosticReport(report);
        if ((bounded['diagnostics'] as Object[]).length === 0 && bounded['truncated'] !== true) {
          throw new Error('Compile rejection contains no diagnostics');
        }
        console.info('DEAL_CHECKER_REJECT ' + JSON.stringify({ generationId: pending.generationId, stage: stage, report: bounded }));
        this.reply(pending.opId, true,
          new CheckerReply(false, '', JSON.stringify(bounded)), '', '');
        return;
      }
      if (stage !== 'compiled') throw new Error('Unknown compile worker stage');
      const result = envelope['result'] as Record<string, Object>;
      const internal = result['internalError'];
      if (internal !== null && internal !== undefined) throw new Error(String(internal));
      const report = result['diagnostics'] as Record<string, Object>;
      const metadata = ['truncated', 'omittedCount', 'omittedAtLeast', 'truncationReason'];
      for (let i = 0; i < metadata.length; i++) {
        if (envelope[metadata[i]] !== undefined) report[metadata[i]] = envelope[metadata[i]];
        if (result[metadata[i]] !== undefined) report[metadata[i]] = result[metadata[i]];
      }
      const bounded = boundDiagnosticReport(report);
      if ((bounded['diagnostics'] as Object[]).length > 0 || bounded['truncated'] === true) {
        console.info('DEAL_CHECKER_REJECT ' + JSON.stringify({ generationId: pending.generationId, stage: stage, report: bounded }));
        this.reply(pending.opId, true,
          new CheckerReply(false, '', JSON.stringify(bounded)), '', '');
        return;
      }
      if (!Array.isArray(result['modules'])) throw new Error('Compiled candidate contains no modules');
      const resultJson = JSON.stringify(result);
      const candidateId: string = jsvmhost.storeCompiled(pending.deal, pending.dealui, resultJson);
      this.reply(pending.opId, true, new CheckerReply(true, candidateId, ''), '', '');
    } catch (error) {
      this.reply(pending.opId, false, null, 'GENERATION_FAILED',
        error instanceof Error ? error.message : String(error));
    }
  }

  protected reply(id: number, ok: boolean, value: Object | null, code: string, message: string): void {
    if (id === 0) return;
    const timing = this.operationTimings.get(id) ?? null;
    this.operationTimings.delete(id);
    if (ok) {
      jsvmhost.deliverMechanism(JSON.stringify(new MechanismReplyWire(id, true, value, null, timing)));
    } else {
      jsvmhost.deliverMechanism(JSON.stringify(new MechanismReplyWire(id, false, null, new MechanismErrorWire(code, message), timing)));
    }
  }

  // Extension point for a private host lane that is staged only outside the
  // production package. Production EmbeddingHost leaves it unhandled so the
  // legacy compile/admission path is unchanged.
  protected handlePrivateOp(opJson: string): boolean {
    return false;
  }

  private handleOp(opJson: string): void {
    if (this.handlePrivateOp(opJson)) return;
    let op: MechanismOp;
    try {
      op = JSON.parse(opJson) as MechanismOp;
    } catch (error) {
      return;
    }
    if (op.module === 'embedding/checker') {
      this.checkerExternal(op);
    } else if (op.function === 'run') {
      try { this.run(op); } catch (error) {
        this.reply(op.id, false, null, 'EMBEDDING_FAILED', error instanceof Error ? error.message : String(error));
      }
    } else if (op.function === 'next') {
      this.next(op);
    } else if (op.module === 'embedding' && op.function === 'dispatch') {
      this.dispatch(op);
    } else if (op.function === 'published') {
      this.published(op);
    } else if (op.function === 'close') {
      this.close(op);
    } else {
      this.reply(op.id, false, null, 'EMBEDDING_FAILED', 'Unknown session mechanism ' + op.function);
    }
  }

  logCompileAssets(): void {
    const assets = JSON.parse(jsvmhost.getCompileAssets()) as CompileAssets;
    console.info('DEAL_ASSETS packLen=' + assets.pack.length +
      ' hasColumn=' + (assets.pack.includes('Column') ? '1' : '0') +
      ' packHead=' + assets.pack.substring(0, 90) +
      ' fw=' + Object.keys(assets.framework).join(','));
  }

  private checkerExternal(op: MechanismOp): void {
    const deal = op.args[0] as string;
    const dealui = op.args[1] as string;
    this.postCompile(op.id, deal, dealui, op.generationId ?? '');
  }

  private run(op: MechanismOp): void {
    const ref = op.args[0] as IdRef;
    const sessionId = 's' + (++this.sequence).toString();
    const delivery = new Delivery(this.secret);
    const epoch = ++this.epoch;
    const resources = this.mountResources(ref.id);
    let ownerRef: NativeOwner | null = null;
    const owner = new NativeOwner(epoch, resources,
      (snapshot: Snapshot, serial: number) => {
        delivery.deliver(this.toSessionSnapshot(snapshot));
        // Auto-publish each produced snapshot so the session's
        // serial/publishedSerial stay in lockstep (mirrors Android's
        // embedding-owned driver and the demo's renderer acceptance).
        const current = ownerRef;
        if (current !== null) {
          try { current.session.published(serial); } catch (error) {}
          this.onSnapshot(current, snapshot, serial);
        }
      },
      (status: string) => {
        this.status = status;
      },
      (reason: string) => {
        this.onFault(ownerRef as NativeOwner, reason);
      },
      (phase: string, actionId: number) => {
        const current = ownerRef;
        if (current !== null) this.onEffect(current, phase, actionId);
      });
    ownerRef = owner;
    this.sessions.set(sessionId, new SessionEntry(owner, delivery));
    this.onOwnerAdded(owner);
    this.reply(op.id, true, new SessionResultWire(sessionId, 'trace-' + sessionId), '', '');
  }

  // Returns the resource inventory for a loaded experience: the fixed
  // bootstrap/protocol/session/adapter resources with fixture.js replaced by the
  // compiled experience factory bundle. Missing checked code cannot mount.
  private mountResources(experienceId: string): Map<string, ArrayBuffer> {
    const compiled: string = jsvmhost.getCompiled(experienceId);
    console.info('DEAL_MOUNT exp=' + experienceId + ' compiled=' + (compiled === '' ? 0 : compiled.length) + ' bytes');
    if (compiled === '') throw new Error('Missing checked experience');
    let fixtureJs: string | null = null;
    try {
      const parsed = JSON.parse(compiled) as CompiledResult;
      fixtureJs = parsed.fixtureJs;
    } catch (_) {
      console.info('DEAL_MOUNT parse failed');
      throw new Error('Invalid checked experience');
    }
    console.info('DEAL_MOUNT fixtureJs=' + (fixtureJs === null ? 'null' : (fixtureJs.length.toString() + ' bytes')));
    const tail = JSON.parse(compiled) as Record<string, Object>;
    console.info('DEAL_MOUNT modules=' + (tail['modules'] === null || tail['modules'] === undefined ? 'null' : 'set') + ' internalError=' + String(tail['internalError']) + ' diag=' + JSON.stringify(tail['diagnostics']).slice(0, 300));
    console.info('DEAL_SOURCE ' + String(tail['source']).slice(0, 400));
    if (fixtureJs === null || fixtureJs === '') throw new Error('Missing checked UI bundle');
    const next = new Map<string, ArrayBuffer>();
    this.resources.forEach((value: ArrayBuffer, key: string) => {
      next.set(key, value);
    });
    next.set('fixture.js', this.utf8('globalThis.dealCapabilityEndpoints=' + JSON.stringify(capabilityEndpoints()) + ';\n' + fixtureJs));
    return next;
  }

  // UTF-8 encodes text into an exactly sized ArrayBuffer (the encoder's backing
  // buffer may exceed the payload, so it is copied to a fresh exact buffer).
  private utf8(text: string): ArrayBuffer {
    const bytes: Uint8Array = new util.TextEncoder().encodeInto(text);
    const exact: ArrayBuffer = new ArrayBuffer(bytes.length);
    const view: Uint8Array = new Uint8Array(exact);
    for (let i = 0; i < bytes.length; i++) {
      view[i] = bytes[i];
    }
    return exact;
  }

  private async next(op: MechanismOp): Promise<void> {
    const ref = op.args[0] as IdRef;
    const cursor = op.args[1] as string;
    const entry = this.sessions.get(ref.id);
    if (entry === undefined) {
      this.reply(op.id, false, null, 'INVALID_HANDLE', 'Unissued or closed session');
      return;
    }
    try {
      const update: SessionUpdate = await entry.delivery.nextAsync(cursor);
      this.reply(op.id, true, update, '', '');
    } catch (error) {
      this.reply(op.id, false, null, 'INVALID_CURSOR', 'Invalid or foreign cursor');
    }
  }

  private async dispatch(op: MechanismOp): Promise<void> {
    const ref = op.args[0] as IdRef;
    const slot = op.args[1] as number;
    const entry = this.sessions.get(ref.id);
    if (entry === undefined) {
      this.reply(op.id, false, null, 'INVALID_HANDLE', 'Unissued or closed session');
      return;
    }
    try {
      const payload = op.args[2] as string | null;
      if (payload !== null && typeof payload !== 'string') throw new Error('Invalid dispatch payload');
      const session = entry.owner.session;
      const current = session.current;
      if (current === null) throw new Error('No snapshot');
      await session.dispatch(slot, current.version, payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Dispatch rejected';
      this.status = 'dispatch error: ' + message;
      this.reply(op.id, false, null, 'EMBEDDING_FAILED', message);
      return;
    }
    this.reply(op.id, true, null, '', '');
  }

  private published(op: MechanismOp): void {
    const ref = op.args[0] as IdRef;
    const entry = this.sessions.get(ref.id);
    if (entry === undefined) return;
    const session = entry.owner.session;
    try {
      // Idempotent: the embedding already auto-publishes each produced
      // snapshot; an explicit acknowledgement is a no-op when already current.
      if (session.serial > session.publishedSerial) {
        session.published(session.serial);
      }
    } catch (error) {
      this.status = 'Native acceptance failed';
    }
  }

  private close(op: MechanismOp): void {
    const ref = op.args[0] as IdRef;
    const entry = this.sessions.get(ref.id);
    if (entry !== undefined) {
      entry.owner.close('Controller close');
      entry.delivery.close('CLOSED');
      this.sessions.delete(ref.id);
      this.onOwnerRemoved(entry.owner);
    }
    this.reply(op.id, true, null, '', '');
  }

  private toSessionSnapshot(snapshot: Snapshot): SessionSnapshot {
    return { tree: snapshot.tree, version: snapshot.version, fault: snapshot.fault };
  }
}
