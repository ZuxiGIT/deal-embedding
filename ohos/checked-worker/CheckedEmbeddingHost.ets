// Private checked compile lane over the existing EmbeddingHost worker pool.
// This file is staged only by the explicit nonpublication candidate preparation;
// it is not exported from Index.ets and is never part of the production HAR.
// The pool's request correlation, scheduling, timeout and settled reply delivery
// are shared with the diagnostic compile-only lane. Supplied checking owns its
// staging and disposable renderer separately from live sessions and issuance.
import jsvmhost from 'libjsvmhost.so';
import util from '@ohos.util';
import { EmbeddingHost, CheckedCompileJob } from './EmbeddingHost';
import { CheckedStagedCandidate, CheckedStageFailure, stageSuppliedCandidate } from './CheckedCandidateStage';
import { CheckedExecutionOwner } from './CheckedExecutionOwner';
import { buildCheckedWorkerInputs } from './CheckedWorkerInputs';

const CHECKED_COMPILE_MODULE: string = 'embedding/checked-compiler';
const CHECKED_COMPILE_FUNCTION: string = 'compile';

export interface CheckedSuppliedCheck {
  compile(deal: string, dealui: string): Promise<string>;
  step(candidateId: string, operation: string, index: number, payload: string): Promise<string>;
  finish(candidateId: string): Promise<null>;
  discard(candidateId: string): Promise<null>;
  dispose(): Promise<void>;
}

export class CheckedHostFailure extends Error {
  readonly code: string;
  readonly evidence: string;
  constructor(code: string, message: string, evidence: string = '') {
    super(message);
    this.code = code;
    this.evidence = evidence;
  }
}

function messageOf(error: Object): string {
  return error instanceof Error ? error.message : String(error);
}

function nextUiTask(): Promise<void> {
  return new Promise<void>(resolve => { setTimeout(() => resolve(), 0); });
}

type ComponentCallback = (owner: CheckedExecutionOwner) => void;
type Compile = (deal: string, dealui: string, inputs: string) => CheckedCompileJob;

class SuppliedConfiguration {
  readonly target: string;
  readonly projections: ReadonlyMap<string, string>;
  readonly assets: ReadonlyMap<string, string>;
  readonly attach: ComponentCallback;
  readonly detach: ComponentCallback;

  constructor(target: string, projections: ReadonlyMap<string, string>, assets: ReadonlyMap<string, string>,
              attach: ComponentCallback, detach: ComponentCallback) {
    if (target !== 'screen' && target !== 'chat' && target !== 'card') {
      throw new CheckedHostFailure('CHECK_FAILED', 'Missing or invalid trusted checking target');
    }
    this.target = target;
    this.projections = new Map<string, string>(projections);
    this.assets = new Map<string, string>(assets);
    this.attach = attach;
    this.detach = detach;
  }
}

enum CheckPhase { New, Compiling, Staged, Settling, Finished, Retired }

// One invocation of createOhosChecking. Holding the only reference to staged
// bytes here lets the native adapter reclaim them without exposing them to JSVM.
class SuppliedRequest implements CheckedSuppliedCheck {
  private phase: CheckPhase = CheckPhase.New;
  private disposed: boolean = false;
  private job: CheckedCompileJob | undefined;
  private candidate: CheckedStagedCandidate | undefined;
  private owner: CheckedExecutionOwner | undefined;
  private stepping: boolean = false;
  private stepSucceeded: boolean = false;
  private retirement: Promise<void> | undefined;
  private disposal: Promise<void> | undefined;
  private readonly config: SuppliedConfiguration;
  private readonly epoch: number;
  private readonly enqueue: Compile;
  private readonly status: (message: string) => void;
  private readonly release: (unsafe: boolean) => void;
  private unsafe: boolean = false;

  constructor(config: SuppliedConfiguration, epoch: number, enqueue: Compile, status: (message: string) => void,
              release: (unsafe: boolean) => void) {
    this.config = config;
    this.epoch = epoch;
    this.enqueue = enqueue;
    this.status = status;
    this.release = release;
  }

  async compile(deal: string, dealui: string): Promise<string> {
    if (this.phase !== CheckPhase.New || this.disposed) {
      throw new CheckedHostFailure('CHECK_FAILED', 'Supplied checking compile already used or retired');
    }
    this.phase = CheckPhase.Compiling;
    try {
      if (deal.length === 0 || dealui.length === 0) {
        throw new CheckedHostFailure('INVALID_ARGUMENT', 'Checking requires a supplied DEAL and Deal UI source pair');
      }
      // Freeze the same packaged assets for input assembly and staging. The
      // input helper rejects nonempty host declarations before queuing work.
      const compileAssets = jsvmhost.getCompileAssets();
      const inputs = buildCheckedWorkerInputs(jsvmhost.getCheckedInputs(), compileAssets, deal, dealui);
      this.requireOpen();
      const job = this.enqueue(deal, dealui, inputs);
      this.job = job;
      if (this.disposed) job.cancel();
      const result = await job.result;
      this.requireOpen();
      const candidateId = 'checked-' + this.epoch.toString() + '-' + util.generateRandomUUID();
      const staged = stageSuppliedCandidate(candidateId, this.config.target, deal, dealui,
        compileAssets, this.config.projections, result);
      if (staged.candidate === null) this.phase = CheckPhase.Retired;
      else {
        this.candidate = staged.candidate;
        this.phase = CheckPhase.Staged;
      }
      return staged.checkerReplyJson;
    } catch (error) {
      this.phase = CheckPhase.Retired;
      this.requireOpen();
      if (error instanceof CheckedHostFailure) throw error;
      if (error instanceof CheckedStageFailure) {
        throw new CheckedHostFailure('CHECK_FAILED', error.message, error.diagnostics);
      }
      throw new CheckedHostFailure('CHECK_FAILED', messageOf(error));
    } finally {
      this.job = undefined;
    }
  }

  async step(candidateId: string, operation: string, index: number, payload: string): Promise<string> {
    const candidate = this.requireCandidate(candidateId);
    if (this.stepping || (this.owner === undefined && (operation !== 'start' || index !== 0))) {
      throw new CheckedHostFailure('CHECK_FAILED', 'Unissued supplied checking step');
    }
    this.stepping = true;
    try {
      let owner = this.owner;
      if (owner === undefined) {
        owner = new CheckedExecutionOwner(this.epoch, candidate, this.config.assets, this.status);
        this.owner = owner;
        this.config.attach(owner);
        this.requireCandidate(candidateId);
      }
      const result = await owner.step(candidateId, operation, index, payload);
      this.requireCandidate(candidateId);
      this.stepSucceeded = true;
      return result;
    } catch (error) {
      this.requireOpen();
      throw new CheckedHostFailure('CHECK_FAILED', messageOf(error));
    } finally {
      this.stepping = false;
    }
  }

  async finish(candidateId: string): Promise<null> {
    this.requireCandidate(candidateId);
    if (this.stepping || !this.stepSucceeded) {
      throw new CheckedHostFailure('CHECK_FAILED', 'Cannot finish before checking steps have settled');
    }
    this.phase = CheckPhase.Settling;
    try {
      await this.retireOwner(false);
      this.requireOpen();
      this.phase = CheckPhase.Finished; // Staging stays private until request disposal.
      return null;
    } catch (error) {
      this.candidate = undefined;
      this.phase = CheckPhase.Retired;
      if (error instanceof CheckedHostFailure) throw error;
      throw new CheckedHostFailure('CHECK_FAILED', messageOf(error));
    }
  }

  async discard(candidateId: string): Promise<null> {
    this.requireCandidate(candidateId);
    this.candidate = undefined;
    this.phase = CheckPhase.Retired;
    await this.retireOwner(true);
    this.requireOpen();
    return null;
  }

  // Required even if compile rejected or finish succeeded. Suppress further
  // results immediately; then await any renderer retirement already underway.
  dispose(): Promise<void> {
    const existing = this.disposal;
    if (existing !== undefined) return existing;
    this.disposed = true;
    this.phase = CheckPhase.Retired;
    this.candidate = undefined;
    this.job?.cancel();
    const disposal = this.disposeRequest();
    this.disposal = disposal;
    return disposal;
  }

  private async disposeRequest(): Promise<void> {
    try {
      await this.retireOwner(true);
    } finally {
      this.release(this.unsafe);
    }
  }

  private requireOpen(): void {
    if (this.disposed) throw new CheckedHostFailure('CANCELLED', 'Supplied checking invocation disposed');
  }

  private requireCandidate(id: string): CheckedStagedCandidate {
    this.requireOpen();
    const candidate = this.candidate;
    if (this.phase !== CheckPhase.Staged || candidate === undefined || candidate.candidateId !== id) {
      throw new CheckedHostFailure('CHECK_FAILED', 'Unissued supplied checking candidate');
    }
    return candidate;
  }

  private retireOwner(abandonPending: boolean): Promise<void> {
    const existing = this.retirement;
    if (existing !== undefined) return existing;
    const owner = this.owner;
    if (owner === undefined) return Promise.resolve();
    // Publish the retirement before entering callbacks; the caller can dispose
    // while finish is waiting, but must never trigger a second detach.
    const retirement = Promise.resolve().then(() => this.cleanup(owner, abandonPending));
    this.retirement = retirement;
    return retirement;
  }

  private async cleanup(owner: CheckedExecutionOwner, abandonPending: boolean): Promise<void> {
    const evidence: string[] = [];
    try { await owner.retire(owner.candidateId, abandonPending); }
    catch (error) { evidence.push(messageOf(error)); }
    this.unsafe = !owner.exitObserved || owner.portCloseFailed;
    // Exit and aboutToDisappear can resolve within an ArkUI render task.
    // Leave each callback's task before mutating the component tree or
    // publishing retirement, matching the verified consumer lifecycle.
    await nextUiTask();
    try { this.config.detach(owner); }
    catch (error) {
      this.unsafe = true;
      evidence.push('Checking component detach failed: ' + messageOf(error));
    }
    try { await owner.waitDisposed(); }
    catch (error) {
      this.unsafe = true;
      evidence.push(messageOf(error));
    } finally {
      await nextUiTask();
      this.owner = undefined;
    }
    if (evidence.length !== 0) {
      throw new CheckedHostFailure(this.unsafe ? 'CLEANUP' : 'CHECK_FAILED', evidence.join('; '));
    }
  }
}

export class CheckedEmbeddingHost extends EmbeddingHost {
  private supplied: SuppliedConfiguration | undefined;
  private suppliedBusy: boolean = false;
  private suppliedUnsafe: boolean = false;
  private suppliedEpoch: number = 0;

  configureSuppliedChecking(target: string, projections: ReadonlyMap<string, string>, assets: ReadonlyMap<string, string>,
                            attach: ComponentCallback, detach: ComponentCallback): void {
    if (this.supplied !== undefined) throw new CheckedHostFailure('CHECK_FAILED', 'Supplied checking already configured');
    this.supplied = new SuppliedConfiguration(target, projections, assets, attach, detach);
  }

  beginSuppliedCheck(): CheckedSuppliedCheck {
    const config = this.supplied;
    if (config === undefined) throw new CheckedHostFailure('CHECK_FAILED', 'Supplied checking not configured');
    if (this.suppliedUnsafe) throw new CheckedHostFailure('CLEANUP', 'Previous checking cleanup was not confirmed');
    if (this.suppliedBusy) throw new CheckedHostFailure('CHECK_FAILED', 'Supplied checking invocation already active');
    this.suppliedBusy = true;
    return new SuppliedRequest(config, ++this.suppliedEpoch,
      (deal: string, dealui: string, inputs: string) => this.enqueueLocalCheckedCompile(deal, dealui, inputs),
      (message: string) => { this.status = message; },
      (unsafe: boolean) => { this.suppliedUnsafe = unsafe; this.suppliedBusy = false; });
  }

  protected handlePrivateOp(opJson: string): boolean {
    let op: Record<string, Object | null>;
    try {
      op = JSON.parse(opJson) as Record<string, Object | null>;
    } catch (_) {
      return false;
    }
    if (op === null || typeof op !== 'object' || Array.isArray(op)) return false;
    if (op['module'] !== CHECKED_COMPILE_MODULE || op['function'] !== CHECKED_COMPILE_FUNCTION) return false;
    const id = op['id'];
    const args = op['args'];
    if (typeof id !== 'number' || !Array.isArray(args) || args.length < 2) return true;
    const list = args as Object[];
    const deal = list[0];
    const dealui = list[1];
    if (typeof deal !== 'string' || typeof dealui !== 'string' || deal.length === 0 || dealui.length === 0) {
      this.reply(id, false, null, 'EMBEDDING_FAILED',
        'Checked compile requires a DEAL and Deal UI source pair');
      return true;
    }
    const knownGeneration = op['generationId'];
    const generationId = typeof knownGeneration === 'string' ? knownGeneration : '';
    try {
      // The exact packaged accessors are the only host inputs. The helper refuses
      // unsupported identities/imports instead of inferring a project.
      const inputsJson = buildCheckedWorkerInputs(jsvmhost.getCheckedInputs(),
        jsvmhost.getCompileAssets(), deal, dealui);
      this.enqueueCompile(id, deal, dealui, generationId, inputsJson, true);
    } catch (error) {
      this.reply(id, false, null, 'EMBEDDING_FAILED',
        error instanceof Error ? error.message : String(error));
    }
    return true;
  }
}
