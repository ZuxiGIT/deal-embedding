// Private, in-memory staging for an isolated supplied-source check. The host
// owns the candidate id, target, correlated compile request and its lifetime.
// Nothing here evaluates code, registers capabilities, stores a public
// Experience, or decides admission. Never send this reply to the public lane.
import { wireByteLength } from './CompileWorkerWire';
import { rendererContractScript } from './Protocol';
import { UiChecker } from './deal-compiler/dealui/checker';
import { DiagnosticOccurrence } from './deal-compiler/diagnostics/diagnostic-occurrence';

const MAX_RESULT_BYTES: number = 8388608;
const ENTRY_JS: string = 'experience_entry.js';
const APP_JS: string = 'experience.js';
const RUNTIME_JS: string = 'deal/runtime.js';
const SCHEMA_JS: string = 'checkpoint-schema.js';

export class CheckedStageFailure extends Error {
  readonly diagnostics: string;
  constructor(message: string, diagnostics: string = '') {
    super(message);
    this.diagnostics = diagnostics;
  }
}

// Strings retain the exact supplied source and compiled output without mutable
// authority or a reusable isolate. bundleJson is filename -> JavaScript source,
// with the same keys as SandboxBundle factories, NOT executable fixture text.
export class CheckedStagedCandidate {
  readonly candidateId: string;
  readonly deal: string;
  readonly dealui: string;
  readonly target: string;
  readonly manifestJson: string;
  readonly bundleJson: string;
  readonly rendererScript: string;
  readonly diagnostics: string;
  readonly entryModule: string = ENTRY_JS;
  readonly appModule: string = APP_JS;

  constructor(candidateId: string, deal: string, dealui: string, target: string,
              manifestJson: string, bundleJson: string, rendererScript: string, diagnostics: string) {
    this.candidateId = candidateId;
    this.deal = deal;
    this.dealui = dealui;
    this.target = target;
    this.manifestJson = manifestJson;
    this.bundleJson = bundleJson;
    this.rendererScript = rendererScript;
    this.diagnostics = diagnostics;
  }
}

export class CheckedStageResult {
  readonly candidate: CheckedStagedCandidate | null;
  readonly checkerReplyJson: string;
  constructor(candidate: CheckedStagedCandidate | null, checkerReplyJson: string) {
    this.candidate = candidate;
    this.checkerReplyJson = checkerReplyJson;
  }
}

function record(value: Object | null, label: string): Record<string, Object | null> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CheckedStageFailure('Invalid object: ' + label);
  }
  return value as Record<string, Object | null>;
}

function text(value: Object | null, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new CheckedStageFailure('Missing text: ' + label);
  return value;
}

function texts(value: Object | null, label: string): string[] {
  if (!Array.isArray(value)) throw new CheckedStageFailure('Invalid array: ' + label);
  const result: string[] = [];
  for (const item of value as Object[]) result.push(text(item, label));
  return result;
}

function submittedSource(file: string, deal: string, dealui: string): string | null {
  if (file === 'experience.deal') return deal;
  if (file === 'experience.dealui') return dealui;
  return null;
}

// The canonical checked project compiler sees the directive-masked DEAL source
// (masking preserves UTF-16 length and line/column positions). Accept the
// revision of either exact submitted form for the application file.
function sourceRevisionMatches(file: string, revision: string, source: string): boolean {
  if (revision === DiagnosticOccurrence.sourceRevision(file, source)) return true;
  if (file !== 'experience.deal') return false;
  const masked = UiChecker.parserSource(source);
  return masked !== source && masked.length === source.length
    && revision === DiagnosticOccurrence.sourceRevision(file, masked);
}

// Preserve the entire v3 report. As on Android, only source-contract errors
// located in the submitted application or view (not generated entry, framework,
// internal or a synthetic range) for the exact submitted bytes can become a
// checker compile rejection. No prefix blame.
function sourceRejection(report: Record<string, Object | null>, deal: string, dealui: string): boolean {
  if (report['failures'] !== undefined) return false;
  const files = report['files'] as Object[];
  const diagnostics = report['diagnostics'] as Object[];
  let hasError: boolean = false;
  for (const item of diagnostics) {
    const diagnostic = record(item, 'diagnostic');
    if (diagnostic['severity'] === 'warning') continue;
    if (diagnostic['severity'] !== 'error' || diagnostic['responsibility'] !== 'SOURCE_CONTRACT') return false;
    const location = record(diagnostic['range'], 'diagnostic range');
    const index = location['file'];
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= files.length
        || location['origin'] !== undefined) return false;
    const file = record(files[index], 'diagnostic file');
    const name = file['file'];
    if (typeof name !== 'string') return false;
    const source = submittedSource(name, deal, dealui);
    if (source === null || typeof file['revision'] !== 'string'
        || !sourceRevisionMatches(name, file['revision'] as string, source)
        || (file['snapshot'] !== 'candidate' && file['snapshot'] !== 'current')) return false;
    const offset = location['offset'];
    if (!Array.isArray(offset) || offset.length !== 2) return false;
    const coordinates = offset as Object[];
    const start = coordinates[0];
    const end = coordinates[1];
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isInteger(start)
        || !Number.isInteger(end) || start < 0 || end < start || end > source.length) return false;
    hasError = true;
  }
  return hasError;
}

function bundle(result: Record<string, Object | null>, runtime: string): string {
  const artifacts = result['artifacts'];
  if (!Array.isArray(artifacts) || artifacts.length === 0 || artifacts.length > 65) {
    throw new CheckedStageFailure('Invalid checked artifact inventory');
  }
  const modules: Record<string, string> = {};
  modules[RUNTIME_JS] = runtime;
  modules[SCHEMA_JS] = text(result['checkpointSchemaJs'], 'checkpoint schema');
  const identities = new Set<string>();
  for (const value of artifacts as Object[]) {
    const artifact = record(value, 'artifact');
    const path = text(artifact['sourcePath'], 'artifact path');
    const identity = text(artifact['modulePath'], 'module identity');
    if (!/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*\.js$/.test(path)
        || path.split('/').some((part: string) => part === '.' || part === '..')
        || modules[path] !== undefined || identities.has(identity)) {
      throw new CheckedStageFailure('Invalid checked artifact identity');
    }
    if ((path === APP_JS) !== (identity === 'experience')
        || (path === ENTRY_JS) !== (identity === 'experience_entry')) {
      throw new CheckedStageFailure('Unexpected application or entry artifact identity');
    }
    identities.add(identity);
    modules[path] = text(artifact['js'], 'artifact source');
  }
  if (modules[ENTRY_JS] === undefined || modules[APP_JS] === undefined) {
    throw new CheckedStageFailure('Missing checked application or entry');
  }
  return JSON.stringify(modules);
}

// Call only for the settled checked request, with the original source and
// immutable packaged assets/projections from that request. No parameters for
// provider grants, composition, fresh generation or restoration in this slice.
export function stageSuppliedCandidate(candidateId: string, target: string, deal: string, dealui: string,
                                       compileAssetsJson: string, projections: ReadonlyMap<string, string>,
                                       resultJson: string): CheckedStageResult {
  if (target !== 'screen' && target !== 'chat' && target !== 'card') {
    throw new CheckedStageFailure('ADMISSION_TARGET: a supplied candidate requires its frozen host target');
  }
  if (candidateId.length === 0 || candidateId.length > 128 || deal.length === 0 || dealui.length === 0) {
    throw new CheckedStageFailure('Missing host candidate identity or source pair');
  }
  const assets = record(JSON.parse(compileAssetsJson) as Object | null, 'compile assets');
  if (Object.keys(record(assets['hostDecls'], 'host declarations')).length !== 0) {
    throw new CheckedStageFailure('Checked supplied candidate requires an empty provider registry');
  }
  const runtime = text(assets['runtime'], 'packaged runtime');
  // Reuse the existing private renderer issue rather than constructing a
  // second renderer policy. It checks the full projection inventory/version.
  const rendererScript = rendererContractScript(target, projections);
  if (resultJson.length > MAX_RESULT_BYTES || wireByteLength(resultJson) > MAX_RESULT_BYTES) {
    throw new CheckedStageFailure('Checked worker reply exceeds limit');
  }
  const result = record(JSON.parse(resultJson) as Object | null, 'checked worker reply');
  const stage = result['stage'];
  if (stage === 'checked-refused') {
    throw new CheckedStageFailure('Checked compile refused: ' + text(result['reason'], 'refusal reason'),
      text(result['detail'], 'refusal detail'));
  }
  const report = record(result['diagnostics'], 'compiler report');
  const diagnostics = JSON.stringify(report);
  if (report['version'] !== 3 || !Array.isArray(report['files']) || !Array.isArray(report['diagnostics'])
      || report['truncated'] !== undefined) {
    throw new CheckedStageFailure('Invalid checked compiler report', diagnostics);
  }
  if (stage !== 'checked-artifacts') {
    if ((stage === 'checked-source-rejected' || stage === 'checked-project-rejected')
        && report['status'] === 'rejected' && sourceRejection(report, deal, dealui)) {
      return new CheckedStageResult(null, JSON.stringify({accepted: false, candidateId: '', diagnostics: diagnostics}));
    }
    throw new CheckedStageFailure('Checked compiler did not produce artifacts', diagnostics);
  }
  if (report['status'] !== 'accepted' || report['failures'] !== undefined) {
    throw new CheckedStageFailure('Invalid accepted compiler report', diagnostics);
  }
  for (const diagnostic of report['diagnostics'] as Object[]) {
    if (record(diagnostic, 'diagnostic')['severity'] !== 'warning') {
      throw new CheckedStageFailure('Accepted checked report carries a non-warning diagnostic', diagnostics);
    }
  }
  const facts = record(result['compilerFacts'], 'compiler facts');
  const providers: string[] = [];
  const manifest: Record<string, Object> = {};
  manifest['imports'] = texts(facts['imports'], 'imports');
  manifest['providers'] = providers;
  manifest['packDigests'] = texts(facts['packDigests'], 'pack digests');
  manifest['packVersions'] = texts(facts['packVersions'], 'pack versions');
  manifest['issuedPackDigest'] = text(facts['issuedPackDigest'], 'issued pack digest');
  manifest['issuedPackVersion'] = text(facts['issuedPackVersion'], 'issued pack version');
  manifest['propConstraints'] = record(JSON.parse(projections.get('prop-constraints.json') as string) as Object | null, 'constraints');
  manifest['cardProfile'] = record(JSON.parse(projections.get('card-profile.json') as string) as Object | null, 'card profile');
  manifest['declarations'] = texts(facts['declarations'], 'declarations');
  manifest['fresh'] = false;
  manifest['target'] = target;
  const candidate = new CheckedStagedCandidate(candidateId, deal, dealui, target, JSON.stringify(manifest),
    bundle(result, runtime), rendererScript, diagnostics);
  // The checker ABI calls successful *compilation* accepted. Only compiled
  // isolated-check.run may decide admission after the required execution steps.
  return new CheckedStageResult(candidate, JSON.stringify({accepted: true, candidateId: candidateId,
    diagnostics: '', manifest: manifest}));
}
