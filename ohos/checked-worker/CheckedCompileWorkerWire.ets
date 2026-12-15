// Opt-in compile mechanism for trusted callers supplying a frozen project.
// This is not a CheckerReply, does not execute the candidate, and cannot admit
// an Experience. The existing worker owns reqId and timing correlation.
import { WireDescriptor, wireByteLength } from './CompileWorkerWire';
import { ClassDeclaration, ExportDeclaration, ImportDeclaration, ProgramNode } from './deal-compiler/ast/nodes';
import { ClosedModuleResolver } from './deal-compiler/checker/module-resolver';
import { UiChecker } from './deal-compiler/dealui/checker';
import { UiDiagnostic } from './deal-compiler/dealui/diagnostic';
import { uiDiagnosticToV3Json } from './deal-compiler/dealui/diagnostic-json';
import { generateUiChecked, UiGenerationSources } from './deal-compiler/dealui/generate-ui';
import { CheckedMetadata, PackModule } from './deal-compiler/dealui/model';
import { UiParser } from './deal-compiler/dealui/parser';
import { CompilerDiagnostic } from './deal-compiler/diagnostics/compiler-diagnostic';
import { DiagnosticStructuredOutput } from './deal-compiler/diagnostics/diagnostic-structured-output';
import { Lexer } from './deal-compiler/lexer/lexer';
import { Parser } from './deal-compiler/parser/parser';
import { compileProjectWithCheckpointJson } from './deal-compiler/project/compile';
import { ModuleRegistry, ProjectModuleInput } from './deal-compiler/project/registry';
import { unconsumedPayload } from './PayloadConsumption';

const APP_MODULE: string = 'experience';
const APP_FILE: string = 'experience.deal';
const UI_FILE: string = 'experience.dealui';
const APP_SPECIFIER: string = './' + APP_MODULE;
const ENTRY_MODULE: string = 'experience_entry';
const ENTRY_FILE: string = 'experience_entry.deal';
const PACK_SPECIFIER: string = './platform.dealui-pack';
const MAX_INPUT_BYTES: number = 262144;
const MAX_OUTPUT_BYTES: number = 8388608;
const MAX_UNITS: number = 64;

function objectValue(value: Object | null, label: string): Record<string, Object | null> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected object: ' + label);
  }
  return value as Record<string, Object | null>;
}

function stringMap(value: Object | null, label: string): Map<string, string> {
  const object = objectValue(value, label);
  const result = new Map<string, string>();
  for (const key of Object.keys(object)) {
    const item = object[key];
    if (key.length === 0 || typeof item !== 'string') throw new Error('Invalid entry: ' + label);
    result.set(key, item);
  }
  return result;
}

function descriptorRecord<T>(entries: Map<string, T>): Record<string, T> {
  const result: Record<string, T> = {};
  entries.forEach((value: T, key: string) => {
    // Do not change the identity of keys inherited by ordinary JSON records.
    if (result[key] !== undefined) throw new Error('Unsupported descriptor key: ' + key);
    result[key] = value;
  });
  return result;
}

function registerUnits(texts: Map<string, string>, files: Map<string, string>, declaration: boolean,
                       sources: Map<string, string>, providers: Map<string, string>): void {
  if (texts.size !== files.size) throw new Error('Inconsistent source file inventory');
  texts.forEach((text: string, provider: string) => {
    const file = files.get(provider);
    if (file === undefined || !/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*\.deal$/.test(file)
        || file.split('/').some((part: string) => part === '.' || part === '..')
        || file.endsWith('.d.deal') !== declaration || file === ENTRY_FILE
        || provider === ENTRY_MODULE || sources.has(file) || providers.has(provider)
        || provider.startsWith('std/')) {
      throw new Error('Invalid or duplicate supplied unit: ' + provider);
    }
    sources.set(file, text);
    providers.set(provider, file);
  });
}

function parseSource(source: string, file: string, diagnostics: CompilerDiagnostic[]): ProgramNode {
  const lexed = new Lexer(source, file, false, true).tokenize();
  const parsed = new Parser(lexed.tokens, file, lexed.directiveEvents, true).parse();
  diagnostics.push(...lexed.diagnostics, ...parsed.diagnostics);
  return parsed.program;
}

// Match the compiler-owned projection of Android's ExperienceCompiler. Raw
// imports come from the submitted application, and declarations from the
// augmented application actually passed to the project compiler. Neither
// establishes the issued provider set, composition, target or admission.
class CompilerFacts {
  readonly imports: string[] = [];
  readonly declarations: string[] = [];
  readonly packDigests: string[] = [];
  readonly packVersions: string[] = [];
  readonly issuedPackDigest: string;
  readonly issuedPackVersion: string;

  constructor(submitted: ProgramNode, augmented: ProgramNode, metadata: CheckedMetadata, pack: PackModule) {
    for (const statement of submitted.statements) {
      if (statement instanceof ImportDeclaration) this.imports.push(statement.modulePath);
    }
    for (const statement of augmented.statements) {
      const declaration = statement instanceof ExportDeclaration ? statement.declaration : statement;
      if (declaration instanceof ClassDeclaration && declaration.name === 'AppState') {
        for (const field of declaration.fields) this.declarations.push(field.name);
      }
    }
    metadata.packDigests.forEach((digest: string) => { this.packDigests.push(digest); });
    metadata.packVersions.forEach((version: string) => { this.packVersions.push(version); });
    this.issuedPackDigest = pack.digest;
    this.issuedPackVersion = pack.version;
  }
}

// The project compiler checks an exact external key before its implementation
// resolver, and lowers std/ specially. Do not reinterpret a host declaration
// registry, an alias, or an unsupported stdlib edge as a selected provider.
function selectedProvider(raw: string, from: string, externals: Map<string, string>,
                          resolver: ModuleRegistry, declaration: boolean): string | null {
  if (raw.startsWith('std/')) return null;
  if (externals.has(raw)) return raw;
  // Only exact external-to-external edges are supported by this flat worker
  // descriptor. Other layouts need the canonical project-discovery path.
  return declaration ? null : resolver.resolveSpecifier(raw, from);
}

function verifyImports(program: ProgramNode, provider: string, file: string,
                       expected: Map<string, string>, providers: Map<string, string>,
                       externals: Map<string, string>, resolver: ModuleRegistry): Record<string, string> {
  const seen = new Set<string>();
  const resolved = new Map<string, string>();
  for (const statement of program.statements) {
    if (!(statement instanceof ImportDeclaration)) continue;
    const raw = statement.modulePath;
    const selected = selectedProvider(raw, provider, externals, resolver, externals.has(provider));
    if (selected === null || expected.get(raw) !== providers.get(selected)
        || !providers.has(selected)) {
      throw new Error('Import provider mismatch: ' + file + ' -> ' + raw);
    }
    seen.add(raw);
    resolved.set(raw, selected);
  }
  if (seen.size !== expected.size) throw new Error('Unused import selection: ' + file);
  return descriptorRecord(resolved);
}

function refusal(reason: string, detail: string): string {
  return JSON.stringify({ stage: 'checked-refused', reason: reason, detail: detail.slice(0, 512) });
}

function sourceFailure(diagnostics: CompilerDiagnostic[], sources: Map<string, string>): string {
  const reportJson = DiagnosticStructuredOutput.toV3Json(diagnostics, sources, [], false);
  const report = objectValue(JSON.parse(reportJson) as Object, 'checked diagnostics');
  const status = report['status'];
  if (status !== 'rejected' && status !== 'failed') {
    return refusal('compiler-contract', 'Unsuccessful checked generation has no failure report');
  }
  const stage = status === 'rejected' ? 'checked-source-rejected' : 'checked-compiler-failed';
  return '{"stage":' + JSON.stringify(stage) + ',"diagnostics":' + reportJson + '}';
}

function uiSourceFailure(error: UiDiagnostic, deal: string, dealui: string): string {
  // Only locations owned by the submitted pair can become a source report.
  // Pack, framework and synthetic/internal locations still fail closed.
  if (error.file !== APP_FILE && error.file !== UI_FILE) {
    return refusal('ui-diagnostic-v3-unavailable', error.message);
  }
  let reportJson: string;
  try {
    // The strict UI producer reports locations in the submitted pair. Attach
    // those exact bytes before projecting through the canonical v3 serializer.
    error.withSources(new Map<string, string>([[APP_FILE, deal], [UI_FILE, dealui]]));
    reportJson = uiDiagnosticToV3Json(error);
    const report = objectValue(JSON.parse(reportJson) as Object, 'ui diagnostics');
    if (report['version'] !== 3 || report['status'] !== 'rejected'
        || !Array.isArray(report['files']) || !Array.isArray(report['diagnostics'])
        || report['failures'] !== undefined || report['truncated'] !== undefined) {
      return refusal('ui-diagnostic-v3-unavailable', error.message);
    }
  } catch (_) {
    return refusal('ui-diagnostic-v3-unavailable', error.message);
  }
  const reply = '{"stage":"checked-source-rejected","diagnostics":' + reportJson + '}';
  if (reply.length > MAX_OUTPUT_BYTES || wireByteLength(reply) > MAX_OUTPUT_BYTES) {
    return refusal('output-bounds', 'Checked worker output exceeds limit');
  }
  return reply;
}

// Same reqId/resultJson fields as the existing worker. The off-thread adapter
// still owns timings and delivery; it must opt into this handler explicitly.
export function compileCheckedWorkerRequest(requestJson: string): string {
  if (requestJson.length > MAX_INPUT_BYTES * 2 + 1024) throw new Error('Checked worker request exceeds limit');
  const request = objectValue(JSON.parse(requestJson) as Object | null, 'worker request');
  const id = request['reqId'];
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    throw new Error('Missing or invalid checked worker request id');
  }
  const deal = request['deal'];
  const view = request['dealui'];
  const assets = request['assets'];
  const result = typeof deal === 'string' && typeof view === 'string' && typeof assets === 'string'
    ? compileCheckedCandidateWire(deal, view, assets)
    : refusal('invalid-request', 'Expected DEAL, Deal UI and frozen checked inputs');
  return JSON.stringify({ reqId: id, resultJson: result });
}

// Use in place of compileCandidateWire only for an explicitly selected worker
// request. `inputsJson` is its immutable checked project, NOT legacy assets.
// The reply stays inside the existing resultJson field; legacy host consumers
// do not recognize these stages. Size limits refuse rather than truncate v3.
export function compileCheckedCandidateWire(deal: string, dealui: string, inputsJson: string): string {
  if (dealui.length === 0 || deal.length + dealui.length + inputsJson.length > MAX_INPUT_BYTES
      || wireByteLength(deal) + wireByteLength(dealui) + wireByteLength(inputsJson) > MAX_INPUT_BYTES) {
    return refusal('input-bounds', 'Expected a UI source pair within the checked worker input limit');
  }
  try {
    const reply = compileChecked(deal, dealui, inputsJson);
    if (reply.length > MAX_OUTPUT_BYTES || wireByteLength(reply) > MAX_OUTPUT_BYTES) {
      return refusal('output-bounds', 'Checked worker output exceeds limit');
    }
    return reply;
  } catch (error) {
    if (error instanceof UiDiagnostic) return uiSourceFailure(error, deal, dealui);
    return refusal('checked-compile-failed', error instanceof Error ? error.message : String(error));
  }
}

function compileChecked(deal: string, dealui: string, inputsJson: string): string {
  const input = objectValue(JSON.parse(inputsJson) as Object | null, 'checked inputs');
  const modules = stringMap(input['modules'], 'modules');
  const files = stringMap(input['sourceFiles'], 'sourceFiles');
  const externals = stringMap(input['externals'], 'externals');
  const externalFiles = stringMap(input['externalSourceFiles'], 'externalSourceFiles');
  const framework = stringMap(input['frameworkModules'], 'frameworkModules');
  const entryDeclarations = stringMap(input['entryDeclarationSpecifiers'], 'entryDeclarationSpecifiers');
  const edges = objectValue(input['importTargets'], 'importTargets');
  const pack = input['pack'];
  if (typeof pack !== 'string' || pack.length === 0 || modules.get(APP_MODULE) !== deal
      || files.get(APP_MODULE) !== APP_FILE || modules.size + externals.size > MAX_UNITS) {
    throw new Error('Inconsistent checked worker application, pack or unit inventory');
  }
  const sources = new Map<string, string>();
  const providers = new Map<string, string>();
  registerUnits(modules, files, false, sources, providers);
  registerUnits(externals, externalFiles, true, sources, providers);
  const frameworkFiles = new Set<string>();
  framework.forEach((file: string, name: string) => {
    if (file === APP_FILE || !sources.has(file) || file.endsWith('.d.deal') || frameworkFiles.has(file)) {
      throw new Error('Invalid supplied framework file: ' + name);
    }
    frameworkFiles.add(file);
  });
  entryDeclarations.forEach((specifier: string, file: string) => {
    if (externalFiles.get(specifier) !== file) throw new Error('Entry declaration provider mismatch: ' + specifier);
  });
  if (Object.keys(edges).length !== sources.size) throw new Error('Inconsistent import inventory');
  const targets = new Map<string, Map<string, string>>();
  const programs = new Map<string, ProgramNode>();
  const diagnostics: CompilerDiagnostic[] = [];
  sources.forEach((text: string, file: string) => {
    const expected = stringMap(edges[file], 'imports for ' + file);
    targets.set(file, expected);
    const masked = UiChecker.parserSource(text);
    if (file.endsWith('.d.deal') && masked !== text) {
      throw new Error('Unsupported UI annotation in supplied declaration: ' + file);
    }
    programs.set(file, parseSource(masked, file, diagnostics));
  });
  if (diagnostics.length !== 0) return sourceFailure(diagnostics, sources);
  const projectInputs: ProjectModuleInput[] = [];
  const masked = new Map<string, string>();
  modules.forEach((text: string, provider: string) => {
    const bytes = UiChecker.parserSource(text);
    masked.set(provider, bytes);
    projectInputs.push(new ProjectModuleInput(provider, bytes, files.get(provider) as string));
  });
  const resolver = new ModuleRegistry(projectInputs, 'src', new ClosedModuleResolver(), null, null, false);
  const resolved = new Map<string, Record<string, string>>();
  providers.forEach((file: string, provider: string) => {
    resolved.set(provider, verifyImports(programs.get(file) as ProgramNode, provider, file,
      targets.get(file) as Map<string, string>, providers, externals, resolver));
  });
  // The bridge digest covers every supplied declaration, including those
  // omitted from the generated entry's imports. Use the same specifier/file
  // inventory subsequently passed to the full project compiler.
  // Opt in to compiler-owned session bridges only in this checked lane.
  const checked = generateUiChecked(UI_FILE, dealui, APP_FILE, PACK_SPECIFIER, pack,
    new UiGenerationSources(sources, targets, framework, entryDeclarations, externalFiles, true));
  const generated = checked.generated;
  if (generated === null || checked.diagnostics.length !== 0) {
    return sourceFailure(checked.diagnostics, sources);
  }
  const issuedPack = UiParser.parsePack(APP_FILE + '.pack', pack);
  const payloadFailure = unconsumedPayload(generated.checked, issuedPack);
  if (payloadFailure !== null) return refusal('payload-unconsumed', payloadFailure);
  // Match Android's Session host support check, not a compiler diagnostic.
  if (generated.checked.effectPolicies.size !== 0 || generated.checked.effectFailures.size !== 0) {
    return refusal('unsupported-effect-handlers', 'This session host does not yet support effect policies or failure mappers');
  }
  masked.set(APP_MODULE, (masked.get(APP_MODULE) as string) + generated.augmentation);
  masked.set(ENTRY_MODULE, generated.source);
  files.set(ENTRY_MODULE, ENTRY_FILE);
  // Recheck the app's edges after augmentation. The new entry may import
  // only the selected app and explicitly supplied entry declarations.
  const entryTargets = new Map<string, string>();
  const generatedDiagnostics: CompilerDiagnostic[] = [];
  const app = parseSource(masked.get(APP_MODULE) as string, APP_FILE, generatedDiagnostics);
  const entry = parseSource(generated.source, ENTRY_FILE, generatedDiagnostics);
  if (generatedDiagnostics.length !== 0) throw new Error('Invalid generated source syntax');
  verifyImports(app, APP_MODULE, APP_FILE, targets.get(APP_FILE) as Map<string, string>,
    providers, externals, resolver);
  for (const statement of entry.statements) {
    if (!(statement instanceof ImportDeclaration)) continue;
    const raw = statement.modulePath;
    if (raw === APP_SPECIFIER) {
      entryTargets.set(raw, APP_FILE);
    } else {
      const file = externalFiles.get(raw);
      if (file === undefined || entryDeclarations.get(file) !== raw) {
        throw new Error('Undeclared generated entry import: ' + raw);
      }
      entryTargets.set(raw, file);
    }
  }
  if (!entryTargets.has(APP_SPECIFIER)) throw new Error('Missing generated application import');
  const entryResolver = new ModuleRegistry(projectInputs.concat([
    new ProjectModuleInput(ENTRY_MODULE, generated.source, ENTRY_FILE)
  ]), 'src', new ClosedModuleResolver(), null, null, false);
  resolved.set(ENTRY_MODULE, verifyImports(entry, ENTRY_MODULE, ENTRY_FILE, entryTargets,
    providers, externals, entryResolver));
  const descriptor = new WireDescriptor('src', 'out', descriptorRecord(masked),
    descriptorRecord(files), descriptorRecord(externals), ENTRY_MODULE);
  // Declared externals were checked from their exact bytes; the canonical
  // compiler indexes those same declaration files, not WireAssets.hostDecls.
  descriptor.externalSourceFiles = descriptorRecord(externalFiles);
  descriptor.resolvedImportTargets = descriptorRecord(resolved);
  const compiled = objectValue(JSON.parse(compileProjectWithCheckpointJson(JSON.stringify(descriptor))) as Object,
    'compiled project');
  if (compiled['internalError'] !== null) {
    return refusal('compiler-internal-error', String(compiled['internalError']));
  }
  const report = objectValue(compiled['diagnostics'], 'diagnostics');
  if (compiled['profile'] !== 'DEAL_V1_6' || report['version'] !== 3
      || !Array.isArray(report['diagnostics']) || !Array.isArray(report['files'])) {
    return refusal('compiler-diagnostic-v3-unavailable', 'Expected the canonical v1.6 compiler report');
  }
  if (report['status'] === 'rejected' || report['status'] === 'failed') {
    const stage = report['status'] === 'rejected' ? 'checked-project-rejected' : 'checked-compiler-failed';
    return JSON.stringify({ stage: stage, diagnostics: report });
  }
  const artifacts = compiled['modules'];
  if (report['status'] !== 'accepted' || !Array.isArray(artifacts) || artifacts.length === 0) {
    return refusal('compiler-contract', 'No accepted compiled artifact set');
  }
  const checkpointSchemaJs = compiled['checkpointSchemaJs'];
  if (typeof checkpointSchemaJs !== 'string' || checkpointSchemaJs.length === 0) {
    return refusal('compiler-contract', 'No compiler-issued checkpoint schema');
  }
  const compilerFacts = new CompilerFacts(programs.get(APP_FILE) as ProgramNode, app,
    generated.checked.metadata, issuedPack);
  return JSON.stringify({ stage: 'checked-artifacts', diagnostics: report, artifacts: artifacts,
    checkpointSchemaJs: checkpointSchemaJs, compilerFacts: compilerFacts });
}
