import worker, { MessageEvents, ErrorEvent } from '@ohos.worker';
import hilog from '@ohos.hilog';
import util from '@ohos.util';
import { buildPackagedCheckedWorkerInputs, stageSuppliedCandidate, CheckedStagedCandidate,
  CHECKING_ASSETS, CheckedExecutionOwner, ExecutionWeb,
  RENDERER_PROJECTIONS, Tree, prop } from 'embedding';
import { DEAL_SOURCE, DEALUI_SOURCE } from '../fixture/Fixture';
import { checkingStartupFailure } from '../entryability/BuildAbility';

// One frozen, supplied-source numeric fixture. No public admission, Session,
// persistence, provider registry, inference, or arbitrary source entry point.
const COMPILER_WORKER: string = 'entry/ets/workers/compiler-worker.ets';
const REQUEST_ID: string = 'checked-numeric-fixture';
const LOG_DOMAIN: number = 0x0DEA1;
const LOG_TAG: string = 'DEAL_CHECKED_GATE';
const COMPILE_DEADLINE_MS: number = 45000;
const WORKER_EXIT_DEADLINE_MS: number = 5000;

interface WorkerReply {
  reqId: string;
  resultJson?: string;
  error?: string;
}

interface StagingInputs {
  runtime: string;
  hostDecls: Record<string, string>;
}

interface StepReport {
  ok: boolean;
  diagnostics: string;
  tree: string;
  handlers: number;
  providerCalls: number;
}

function errorText(error: Object): string {
  return error instanceof Error ? error.message : String(error);
}

// A promise resolved by ArkUI/ArkWeb can resume while the current render is
// still on the stack. Cross a task boundary before changing the component tree.
function nextUiTask(): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout((): void => resolve(), 0); });
}

@Entry
@Component
struct CheckedCompileConsumer {
  @State private verdict: string = 'RUNNING';
  @State private detail: string = 'Preparing the packaged checked inputs';
  @State private mountedEpochs: number[] = [];
  private owner: CheckedExecutionOwner | null = null;
  private cancelWorker: (() => void) | null = null;
  private active: boolean = false;

  aboutToAppear(): void {
    this.active = true;
    this.runFixture();
  }

  aboutToDisappear(): void {
    this.active = false;
    this.cancelWorker?.();
    const owner = this.owner;
    if (owner !== null && owner.live) owner.stop('Fixture page disappeared');
  }

  private report(verdict: string, detail: string): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, '%{public}s', verdict + ' ' + detail);
    // Owner status can be delivered synchronously by a lifecycle callback.
    // Keep logging immediate, but publish UI state only on a later task.
    setTimeout((): void => {
      if (this.active) {
        this.verdict = verdict;
        this.detail = detail;
      }
    }, 0);
  }

  private async runFixture(): Promise<void> {
    try {
      if (checkingStartupFailure !== '') throw new Error(checkingStartupFailure);
      const assets: string = buildPackagedCheckedWorkerInputs(DEAL_SOURCE, DEALUI_SOURCE);
      this.report('RUNNING', 'Dispatching the Stage compile worker');
      const resultJson: string = await this.compile(assets);
      if (!this.active) throw new Error('Fixture page disappeared');
      const projections: Map<string, string> = this.readAssets(RENDERER_PROJECTIONS);
      // Staging uses only the exact linked runtime and the empty host registry
      // already required by buildPackagedCheckedWorkerInputs for this fixture.
      const compileAssets: StagingInputs = { runtime: this.readRaw('checked-fixture/deal-runtime.js'), hostDecls: {} };
      const staged = stageSuppliedCandidate(REQUEST_ID, 'screen', DEAL_SOURCE, DEALUI_SOURCE,
        JSON.stringify(compileAssets), projections, resultJson);
      const candidate = staged.candidate;
      if (candidate === null) throw new Error('Fixture staging rejected: ' + staged.checkerReplyJson.slice(0, 300));
      this.report('RUNNING', 'Staged checked-artifacts candidate=' + candidate.candidateId);
      const checkingAssets: Map<string, string> = this.readAssets(CHECKING_ASSETS);
      const firstWebId: number = await this.runOwner(1, candidate, checkingAssets, true, -1);
      await this.runOwner(2, candidate, checkingAssets, false, firstWebId);
      if (!this.active) throw new Error('Fixture page disappeared');
      this.report('PASS', 'Numeric checker fixture complete: two Web lifecycles, no public admission');
    } catch (error) {
      this.report('FAIL', errorText(error));
    }
  }

  private compile(assets: string): Promise<string> {
    const thread = new worker.ThreadWorker(COMPILER_WORKER);
    return new Promise<string>((resolve, reject) => {
      let reply: string | undefined;
      let failure: string = '';
      let stopping: boolean = false;
      let exitTimer: number = -1;
      const stop = (): void => {
        if (stopping) return;
        stopping = true;
        clearTimeout(compileTimer);
        exitTimer = setTimeout((): void => {
          this.cancelWorker = null;
          reject(new Error(failure + (failure === '' ? '' : '; ') + 'CLEANUP: Stage worker exit not observed'));
        }, WORKER_EXIT_DEADLINE_MS);
        try { thread.terminate(); } catch (error) {
          failure += (failure === '' ? '' : '; ') + 'Worker termination request failed: ' + errorText(error);
        }
      };
      const fail = (reason: string): void => {
        if (failure === '') failure = reason;
        stop();
      };
      const compileTimer: number = setTimeout((): void => fail('Stage worker reply deadline'), COMPILE_DEADLINE_MS);
      this.cancelWorker = (): void => fail('Fixture page disappeared');
      thread.onexit = (code: number): void => {
        this.cancelWorker = null;
        clearTimeout(compileTimer);
        clearTimeout(exitTimer);
        if (failure !== '') {
          reject(new Error(failure));
        } else if (reply === undefined) {
          reject(new Error('Stage worker exited before reply, code=' + code));
        } else {
          this.report('RUNNING', 'Correlated worker result; worker exit observed code=' + code);
          resolve(reply);
        }
      };
      try {
        thread.onmessage = (event: MessageEvents): void => {
          if (stopping) return;
          try {
            if (typeof event.data !== 'string') throw new Error('Stage worker reply was not text');
            const parsed = JSON.parse(event.data) as WorkerReply;
            if (parsed.reqId !== REQUEST_ID) throw new Error('Stage worker correlation mismatch');
            if (parsed.error !== undefined) throw new Error('Stage worker: ' + parsed.error);
            if (typeof parsed.resultJson !== 'string') throw new Error('Stage worker reply has no resultJson');
            reply = parsed.resultJson;
            stop();
          } catch (error) { fail(errorText(error)); }
        };
        thread.onmessageerror = (): void => fail('Stage worker message error');
        thread.onAllErrors = (event: ErrorEvent): void => fail('Stage worker error: ' + event.message);
        thread.postMessage(JSON.stringify({ reqId: REQUEST_ID, deal: DEAL_SOURCE,
          dealui: DEALUI_SOURCE, assets: assets, checked: true }));
      } catch (error) { fail(errorText(error)); }
    });
  }

  private readRaw(path: string): string {
    const context = this.getUIContext().getHostContext();
    if (context === undefined) throw new Error('Fixture resource context unavailable');
    const bytes: Uint8Array = context.resourceManager.getRawFileContentSync(path);
    return util.TextDecoder.create('utf-8', { fatal: true }).decodeToString(bytes);
  }

  private readAssets(names: ReadonlyArray<string>): Map<string, string> {
    const assets: Map<string, string> = new Map<string, string>();
    for (const name of names) assets.set(name, this.readRaw('generated/' + name));
    return assets;
  }

  private async runOwner(epoch: number, candidate: CheckedStagedCandidate,
    assets: ReadonlyMap<string, string>, exercise: boolean, previousWebId: number): Promise<number> {
    if (!this.active) throw new Error('Fixture page disappeared');
    const owner = new CheckedExecutionOwner(epoch, candidate, assets, (message: string): void => {
      if (this.owner?.epoch === epoch) this.report('RUNNING', 'epoch=' + epoch + ' ' + message);
    });
    this.owner = owner;
    this.mountedEpochs = [epoch];
    let webId: number = -1;
    let stepFailure: string = '';
    let cleanupFailure: string = '';
    try {
      // The owner holds the start request until its real exact-origin ready
      // message arrives; the returned report confirms the startup handshake.
      await this.checkValue(owner, 'start', 'start', 0, 'null', 3);
      webId = owner.controller.getWebId();
      if (!Number.isSafeInteger(webId) || webId < 0 || webId === previousWebId) {
        throw new Error('Expected a distinct attached Web; webId=' + webId + ' previousWebId=' + previousWebId);
      }
      this.report('RUNNING', 'epoch=' + epoch + ' Web attached webId=' + webId);
      if (exercise) {
        await this.checkValue(owner, 'handler-1', 'handler', 0, 'null', 1);
        const slot = await this.checkValue(owner, 'handler-2', 'handler', 0, 'null', 1);
        await this.checkValue(owner, 'event', 'event', slot, '9', 9);
      }
    } catch (error) {
      stepFailure = errorText(error);
    } finally {
      // A termination API return is not an exit receipt. Keep the actual Web
      // mounted until retire settles, then remove it even on a failed exit.
      try {
        await owner.retire(candidate.candidateId);
        if (!owner.terminationAccepted || !owner.exitObserved || owner.exitReason !== RenderExitReason.ProcessWasKilled) {
          throw new Error('CLEANUP: expected accepted termination and observed killed renderer');
        }
      } catch (error) {
        cleanupFailure = errorText(error);
      }
      await nextUiTask();
      if (this.active) this.mountedEpochs = [];
      try {
        await owner.waitDisposed();
        if (!owner.componentDisposed || owner.live || owner.portCloseFailed || owner.ports.length !== 0) {
          throw new Error('CLEANUP: Web owner still has live resources');
        }
      } catch (error) {
        cleanupFailure += (cleanupFailure === '' ? '' : '; ') + errorText(error);
      }
      // waitDisposed resolves from ExecutionWeb.aboutToDisappear. That is
      // the required lifecycle receipt, not a render-completion barrier.
      // Leave that render task before publishing cleanup or constructing the
      // next controller, including when cleanup rejected.
      await nextUiTask();
      this.owner = null;
    }
    if (stepFailure !== '' || cleanupFailure !== '') {
      throw new Error('epoch=' + epoch + ' ' + [stepFailure, cleanupFailure].filter((s: string) => s !== '').join('; '));
    }
    this.report('RUNNING', 'epoch=' + epoch + ' cleanup exitReason=' + owner.exitReason +
      ' terminationAccepted=' + owner.terminationAccepted + ' componentDisposed=' + owner.componentDisposed +
      ' remainingPorts=' + owner.ports.length);
    return webId;
  }

  private async checkValue(owner: CheckedExecutionOwner, label: string, operation: string,
    index: number, payload: string, expected: number): Promise<number> {
    if (!this.active) throw new Error('Fixture page disappeared');
    const report = JSON.parse(await owner.step(owner.candidateId, operation, index, payload)) as StepReport;
    if (!report.ok || report.diagnostics !== '' || report.handlers !== 1 || report.providerCalls !== 0) {
      throw new Error(label + ' invalid checker reply: ' + report.diagnostics.slice(0, 300) +
        ' handlers=' + report.handlers + ' providerCalls=' + report.providerCalls);
    }
    const tree = JSON.parse(report.tree) as Tree;
    const fields = tree.children.filter((node: Tree) => node.component === 'ui.NumberField');
    if (fields.length !== 1) throw new Error(label + ' expected exactly one NumberField');
    const value = prop(fields[0], 'value')?.numberValue;
    const slot = prop(fields[0], 'onChange')?.actionSlot;
    if (value !== expected || slot === undefined || !Number.isSafeInteger(slot) || slot < 0) {
      throw new Error(label + ' expected NumberField value=' + expected + ' and valid onChange slot; observed value=' + value + ' slot=' + slot);
    }
    this.report('RUNNING', 'epoch=' + owner.epoch + ' ' + label + ' value=' + value + ' slot=' + slot +
      ' handlers=' + report.handlers + ' providerCalls=' + report.providerCalls);
    return slot;
  }

  build() {
    Column() {
      Text('Checked numeric fixture').fontSize(22)
      Text(this.verdict).fontSize(18).margin({ top: 16 })
      Text(this.detail).fontSize(12).margin({ top: 8 })
      ForEach(this.mountedEpochs, (_epoch: number) => {
        ExecutionWeb({ owner: this.owner })
      }, (epoch: number): string => epoch.toString())
    }.padding(24).width('100%')
  }
}
