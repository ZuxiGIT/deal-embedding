import worker, { MessageEvents, ErrorEvent } from '@ohos.worker';
import hilog from '@ohos.hilog';
import { buildPackagedCheckedWorkerInputs } from 'embedding';
import { DEAL_SOURCE, DEALUI_SOURCE } from '../fixture/Fixture';

// Isolated launchable consumer for the next bounded compile-only integration.
// It sends the unchanged Android numeric fixture through the real consumer-owned
// Stage worker entry. The worker imports the candidate HAR's checked compile
// entry, runs the genuine checked compiler, and returns compilation artifacts.
// This page never admits, stores, mounts, executes, restores or renders a
// candidate; it only reports the compile stage and artifact inventory.
const COMPILER_WORKER: string = 'entry/ets/workers/compiler-worker.ets';
const REQUEST_ID: string = 'checked-numeric-fixture';
const LOG_DOMAIN: number = 0x0DEA1;
const LOG_TAG: string = 'DEAL_CHECKED_GATE';

@Entry
@Component
struct CheckedCompileConsumer {
  @State private verdict: string = 'RUNNING';
  @State private detail: string = 'Preparing the packaged checked inputs';

  aboutToAppear(): void {
    this.runCheckedCompile();
  }

  private report(verdict: string, detail: string): void {
    this.verdict = verdict;
    this.detail = detail;
    hilog.info(LOG_DOMAIN, LOG_TAG, '%{public}s', verdict + ' ' + detail);
  }

  private runCheckedCompile(): void {
    try {
      const assets = buildPackagedCheckedWorkerInputs(DEAL_SOURCE, DEALUI_SOURCE);
      this.detail = 'Dispatching the Stage compile worker';
      const compileWorker = new worker.ThreadWorker(COMPILER_WORKER);
      compileWorker.onmessage = (event: MessageEvents): void => {
        this.settle(compileWorker, String(event.data));
      };
      compileWorker.onAllErrors = (event: ErrorEvent): void => {
        this.report('FAIL', 'worker error: ' + event.message);
      };
      compileWorker.postMessage(JSON.stringify({ reqId: REQUEST_ID, deal: DEAL_SOURCE,
        dealui: DEALUI_SOURCE, assets: assets, checked: true }));
    } catch (error) {
      this.report('FAIL', error instanceof Error ? error.message : String(error));
    }
  }

  private settle(compileWorker: worker.ThreadWorker, data: string): void {
    try {
      const reply = JSON.parse(data) as Record<string, Object | null>;
      if (reply['reqId'] !== REQUEST_ID) return;
      compileWorker.terminate();
      const workerError = reply['error'];
      if (workerError !== undefined) {
        this.report('FAIL', 'worker: ' + String(workerError));
        return;
      }
      const resultJson = reply['resultJson'];
      if (typeof resultJson !== 'string') {
        this.report('FAIL', 'worker reply has no resultJson');
        return;
      }
      const envelope = JSON.parse(resultJson) as Record<string, Object | null>;
      const stage = String(envelope['stage']);
      if (stage !== 'checked-artifacts') {
        this.report('FAIL', 'stage ' + stage + ' ' + resultJson.slice(0, 300));
        return;
      }
      const artifacts = envelope['artifacts'] as Object[];
      const facts = envelope['compilerFacts'] as Record<string, Object | null>;
      const declarations = facts['declarations'] as Object[];
      const packDigests = facts['packDigests'] as Object[];
      this.report('PASS', 'checked-artifacts modules=' + String(artifacts.length)
        + ' declarations=' + JSON.stringify(declarations)
        + ' packDigests=' + String(packDigests.length));
    } catch (error) {
      this.report('FAIL', error instanceof Error ? error.message : String(error));
    }
  }

  build() {
    Column() {
      Text('Checked compile gate').fontSize(22)
      Text(this.verdict).fontSize(18).margin({ top: 16 })
      Text(this.detail).fontSize(12).margin({ top: 8 })
    }.padding(24).width('100%')
  }
}
