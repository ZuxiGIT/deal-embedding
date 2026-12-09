// Compile-worker wire: the pure string->string compile lane shared by the
// main-thread EmbeddingHost and the compile worker pool. Receives the deal
// source, the deal view source, and the compile-assets JSON; runs the
// generateUi lane and the authoritative DEAL project compile like the in-process
// compileExperience, and returns a discriminated JSON envelope:
//   {"stage":"ui-failed","internalError":"...","diagnostics":[...]}
//   {"stage":"compiled","result":{source,augmentation,profile,diagnostics,
//      modules,internalError,fixtureJs}}
// The compiler is stateless (in-memory VFS, no platform APIs), so this runs
// unchanged on a worker thread.
import { compileProjectJson, inspectProjectJson } from './deal-compiler/project/compile';
import { generateUiWire, inspectUiWire } from './deal-compiler/dealui/generate-ui';
import { inspectDealSyntax } from './deal-compiler/dealui/inspect-deal-syntax';
import { InspectionDiagnostics } from './deal-compiler/dealui/inspection-diagnostics';
import { ImportDeclaration } from './deal-compiler/ast/nodes';
import { TokenType } from './deal-compiler/ast/token-type';
import { Lexer } from './deal-compiler/lexer/lexer';
import { TemplateScanner } from './deal-compiler/lexer/template-scanner';

export function wireByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 128) bytes++;
    else if (code < 2048) bytes += 2;
    else if (code >= 55296 && code <= 56319 && i + 1 < text.length
      && text.charCodeAt(i + 1) >= 56320 && text.charCodeAt(i + 1) <= 57343) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

export function boundDiagnosticReport(input: Record<string, Object | null>): Record<string, Object | null> {
  const diagnostics = input['diagnostics'];
  if (!Array.isArray(diagnostics)) throw new Error('Compiler diagnostics must be an array');
  const report: Record<string, Object | null> = {};
  const keys = Object.keys(input);
  for (let i = 0; i < keys.length; i++) report[keys[i]] = input[keys[i]];
  const retained: Object[] = diagnostics.slice(0, 32);
  const upstream = input['truncated'] === true;
  const countLimited = diagnostics.length > 32;
  let byteLimited = false;
  while (true) {
    report['diagnostics'] = retained;
    if (upstream || countLimited || byteLimited) {
      report['truncated'] = true;
      if (!upstream) {
        report['omittedCount'] = diagnostics.length - retained.length;
        report['truncationReason'] = countLimited
          ? (byteLimited ? 'count-limit,byte-limit' : 'count-limit') : 'byte-limit';
      } else {
        const known = input['omittedCount'];
        report['omittedCount'] = typeof known === 'number'
          ? known + diagnostics.length - retained.length : null;
        const minimum = input['omittedAtLeast'];
        if (typeof minimum === 'number' || typeof known !== 'number') {
          report['omittedAtLeast'] = (typeof minimum === 'number' ? minimum : 1)
            + diagnostics.length - retained.length;
        }
        const reason = input['truncationReason'];
        report['truncationReason'] = (typeof reason === 'string' ? reason : 'upstream-limit')
          + (countLimited ? ',count-limit' : '') + (byteLimited ? ',byte-limit' : '');
      }
    }
    if (wireByteLength(JSON.stringify(report)) <= 32768) return report;
    if (retained.length === 0) throw new Error('Compiler diagnostic report metadata exceeds byte budget');
    retained.pop();
    byteLimited = true;
  }
}

function compilerDiagnosticReport(input: Record<string, Object | null>,
                                  internalError: Object | null): Record<string, Object | null> {
  try {
    return boundDiagnosticReport(input);
  } catch (error) {
    if (internalError === null || internalError === undefined) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }
    const fallback: Record<string, Object | null> = {};
    fallback['diagnostics'] = [];
    fallback['truncated'] = true;
    fallback['omittedCount'] = null;
    fallback['truncationReason'] = 'invalid-diagnostic-report';
    return fallback;
  }
}

function uiFailure(diagnostics: Object[], internalError: Object | null,
                   truncated: boolean, metadata: Record<string, Object | null> = {}): string {
  const input: Record<string, Object | null> = {};
  const keys = Object.keys(metadata);
  for (let i = 0; i < keys.length; i++) input[keys[i]] = metadata[keys[i]];
  input['diagnostics'] = diagnostics;
  input['truncated'] = truncated;
  const report = compilerDiagnosticReport(input, internalError);
  report['stage'] = 'ui-failed';
  report['internalError'] = internalError;
  return JSON.stringify(report);
}

function compiledReport(compiled: Record<string, Object | null>): Record<string, Object | null> {
  const internal = compiled['internalError'];
  const report = compilerDiagnosticReport(compiled['diagnostics'] as Record<string, Object | null>, internal);
  compiled['diagnostics'] = report;
  if ((report['diagnostics'] as Object[]).length > 0 || report['truncated'] === true
    || compiled['internalError'] !== null) compiled['modules'] = null;
  return compiled;
}

class WireStd {
  js: string;
  decl: string;

  constructor(js: string, decl: string) {
    this.js = js;
    this.decl = decl;
  }
}

class WireAssets {
  runtime: string;
  pack: string;
  std: Record<string, WireStd>;
  framework: Record<string, string>;
  hostDecls: Record<string, string>;

  constructor(runtime: string, pack: string, std: Record<string, WireStd>,
              framework: Record<string, string>, hostDecls: Record<string, string>) {
    this.runtime = runtime;
    this.pack = pack;
    this.std = std;
    this.framework = framework;
    this.hostDecls = hostDecls;
  }
}

export class WireDescriptor {
  moduleRootText: string;
  outputRoot: string;
  modules: Record<string, string>;
  sourceFiles: Record<string, string>;
  externals: Record<string, string>;
  languageVersion?: string;
  entryModule?: string;
  externalSourceFiles?: Record<string, string>;
  resolvedImportTargets?: Record<string, Record<string, string>>;

  constructor(moduleRootText: string, outputRoot: string, modules: Record<string, string>,
              sourceFiles: Record<string, string>, externals: Record<string, string>,
              entryModule?: string) {
    this.moduleRootText = moduleRootText;
    this.outputRoot = outputRoot;
    this.modules = modules;
    this.sourceFiles = sourceFiles;
    this.externals = externals;
    // Only executable compilation has a selected entry. Partial-source
    // diagnostic inspection retains its existing descriptor contract.
    if (entryModule !== undefined) {
      this.languageVersion = '1.6';
      this.entryModule = entryModule;
    }
  }
}

function parseWireAssets(assetsJson: string): WireAssets {
  const raw = JSON.parse(assetsJson) as Record<string, Object | null>;
  const stdRaw = raw['std'] as Record<string, Object | null>;
  const std: Record<string, WireStd> = {};
  const stdKeys = Object.keys(stdRaw);
  for (let i = 0; i < stdKeys.length; i++) {
    const entry = stdRaw[stdKeys[i]] as Record<string, Object | null>;
    std[stdKeys[i]] = new WireStd(entry['js'] as string, entry['decl'] as string);
  }
  const fwRaw = raw['framework'] as Record<string, Object | null>;
  const framework: Record<string, string> = {};
  const fwKeys = Object.keys(fwRaw);
  for (let j = 0; j < fwKeys.length; j++) {
    framework[fwKeys[j]] = fwRaw[fwKeys[j]] as string;
  }
  const declsRaw = raw['hostDecls'] as Record<string, Object | null>;
  const hostDecls: Record<string, string> = {};
  const declKeys = Object.keys(declsRaw);
  for (let k = 0; k < declKeys.length; k++) {
    hostDecls[declKeys[k]] = declsRaw[declKeys[k]] as string;
  }
  return new WireAssets(raw['runtime'] as string, raw['pack'] as string, std, framework, hostDecls);
}

function compilerSourceMask(source: string): string {
  return source.replace(/^(\s*)\/\/ @(ui-(?:update|effect|effect-policy|effect-failure))(\s*)$/gm, '$1//  $2$3');
}

function sourceProject(deal: string, assets: WireAssets, entryModule?: string): WireDescriptor {
  const modules: Record<string, string> = { 'app': compilerSourceMask(deal) };
  const files: Record<string, string> = { 'app': 'app.deal' };
  const names = Object.keys(assets.framework);
  for (let i = 0; i < names.length; i++) {
    modules['ui.' + names[i]] = assets.framework[names[i]];
    files['ui.' + names[i]] = 'ui/' + names[i] + '.deal';
  }
  return new WireDescriptor('src', 'out', modules, files, assets.hostDecls, entryModule);
}

function referencesGeneratedAccessor(source: string): boolean {
  const pending: string[] = [source];
  while (pending.length > 0) {
    const text = pending.pop() as string;
    const tokens = new Lexer(text, 'app.deal').tokenize().tokens;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.type === TokenType.IDENTIFIER && /^uiItems[0-9]+$/.test(token.lexeme)) return true;
      if (token.type === TokenType.TEMPLATE_LITERAL) {
        const segments = TemplateScanner.scan(token.lexeme, 0).segments;
        for (let j = 0; j < segments.length; j++) {
          if (segments[j].interpolation) {
            pending.push(token.lexeme.substring(segments[j].start + 2, segments[j].end));
          }
        }
      }
    }
  }
  return false;
}

function supplementalSkip(deal: string): string | null {
  const syntax = inspectDealSyntax('app.deal', compilerSourceMask(deal), new InspectionDiagnostics());
  if (syntax.damaged) return 'deal-syntax-errors';
  for (let i = 0; i < syntax.program.statements.length; i++) {
    const statement = syntax.program.statements[i];
    if (statement instanceof ImportDeclaration
      && /(^|\/)experience_entry(?:\.deal)?$/.test(statement.modulePath)) {
      return 'generated-entry-dependency';
    }
  }
  return referencesGeneratedAccessor(deal) ? 'generated-accessor-dependency' : null;
}

function diagnosticKey(value: Object): string {
  const diagnostic = value as Record<string, Object | null>;
  const range = diagnostic['range'] as Record<string, Object | null>;
  return JSON.stringify([diagnostic['code'], diagnostic['severity'], diagnostic['message'],
    range['file'], range['startLine'], range['startColumn'], range['endLine'], range['endColumn'],
    range['startScalarOffset'], range['endScalarOffset'], range['scalarLength'], range['origin'],
    diagnostic['notes'], diagnostic['expected'] ?? '', diagnostic['actual'] ?? '',
    diagnostic['repairArtifact'] ?? '']);
}

function appendDiagnostics(target: Object[], incoming: Object[]): void {
  for (let i = 0; i < incoming.length; i++) {
    const key = diagnosticKey(incoming[i]);
    let duplicate = false;
    for (let j = 0; j < target.length; j++) {
      if (diagnosticKey(target[j]) === key) { duplicate = true; break; }
    }
    if (!duplicate) target.push(incoming[i]);
  }
}

function rejectedUi(deal: string, assets: WireAssets, inspected: Record<string, Object | null>,
                    strictDiags: Object[], strictTruncated: boolean): string {
  const collected = inspected['diagnostics'] as Object[];
  let truncated = inspected['truncated'] === true || strictTruncated;
  const internal = inspected['internalError'];
  if (internal !== null && internal !== undefined) return uiFailure(collected, internal, truncated);
  const diagnostics: Object[] = [];
  appendDiagnostics(diagnostics, collected.length > 0 ? collected : strictDiags);
  const skip = supplementalSkip(deal);
  if (skip !== null) {
    const metadata: Record<string, Object | null> = {};
    metadata['supplementalSkipped'] = skip;
    return uiFailure(diagnostics, null, truncated, metadata);
  }
  let compiled: Record<string, Object | null>;
  try {
    compiled = JSON.parse(inspectProjectJson(JSON.stringify(sourceProject(deal, assets)))) as Record<string, Object | null>;
  } catch (error) {
    return uiFailure(diagnostics, error instanceof Error ? error.message : String(error), truncated);
  }
  const compileError = compiled['internalError'];
  try {
    const report = compiled['diagnostics'] as Record<string, Object | null>;
    appendDiagnostics(diagnostics, report['diagnostics'] as Object[]);
    truncated = truncated || report['truncated'] === true;
  } catch (error) {
    if (compileError === null || compileError === undefined) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }
    truncated = true;
  }
  return uiFailure(diagnostics, compileError, truncated);
}

function assembleFixture(assets: WireAssets, modules: Array<Object>): string {
  const factories: string[] = [];
  const stdNames = Object.keys(assets.std);
  const runtimePaths: string[] = ['deal/runtime.js'];
  for (let i = 0; i < stdNames.length; i++) {
    runtimePaths.push('std/' + stdNames[i] + '.js');
  }
  const runtimeSources: string[] = [assets.runtime];
  for (let j = 0; j < stdNames.length; j++) {
    runtimeSources.push(assets.std[stdNames[j]].js);
  }
  for (let k = 0; k < runtimePaths.length; k++) {
    factories.push(JSON.stringify(runtimePaths[k])
      + ':function(require,module,exports,process,console){\n' + runtimeSources[k] + '\n}');
  }
  for (let m = 0; m < modules.length; m++) {
    const mod = modules[m] as Record<string, Object | null>;
    factories.push(JSON.stringify(mod['sourcePath'] as string)
      + ':function(require,module,exports,process,console){\n' + (mod['js'] as string) + '\n}');
  }
  return 'globalThis.fixtureFactories=Object.freeze({' + factories.join(',\n') + '});';
}

export function compileCandidateWire(deal: string, dealui: string, assetsJson: string): string {
  try {
    return compileCandidate(deal, dealui, assetsJson);
  } catch (error) {
    return uiFailure([], error instanceof Error ? error.message : String(error), false);
  }
}

function compileCandidate(deal: string, dealui: string, assetsJson: string): string {
  const assets = parseWireAssets(assetsJson);
  // Semantic admission belongs to the complete project compiler below. A
  // separate host-declaration checker can disagree on imported class fields.
  if (dealui.length === 0) {
    const compiled = compiledReport(JSON.parse(compileProjectJson(JSON.stringify(
      new WireDescriptor('Main', 'out', { 'Main': deal },
        { 'Main': 'Main/Main.deal' }, assets.hostDecls, 'Main')))) as Record<string, Object | null>);
    return '{"stage":"compiled","result":' + JSON.stringify({
      source: null, augmentation: null,
      profile: compiled['profile'], diagnostics: compiled['diagnostics'],
      modules: compiled['modules'], internalError: compiled['internalError'],
      fixtureJs: null
    }) + '}';
  }
  const framework = new Map<string, string>();
  const fwKeys = Object.keys(assets.framework);
  for (let f = 0; f < fwKeys.length; f++) {
    framework.set(fwKeys[f], assets.framework[fwKeys[f]]);
  }
  const gen = JSON.parse(generateUiWire('app.dealui', dealui, 'app.deal', deal,
    './platform.dealui-pack', assets.pack, framework)) as Record<string, Object | null>;
  const genError = gen['internalError'];
  const genDiags = gen['diagnostics'] as Object[];
  if (genError !== null && genError !== undefined) {
    return uiFailure(genDiags, genError, gen['truncated'] === true);
  }
  if (genDiags.length > 0 || gen['truncated'] === true) {
    const inspected = JSON.parse(inspectUiWire('app.dealui', dealui, 'app.deal', deal,
      './platform.dealui-pack', assets.pack, framework)) as Record<string, Object | null>;
    return rejectedUi(deal, assets, inspected, genDiags, gen['truncated'] === true);
  }
  const descriptor = sourceProject(deal, assets, 'experience_entry');
  descriptor.modules['app'] += gen['augmentation'] as string;
  descriptor.modules['experience_entry'] = gen['source'] as string;
  descriptor.sourceFiles['experience_entry'] = 'experience_entry.deal';
  const compiled = compiledReport(JSON.parse(compileProjectJson(JSON.stringify(descriptor))) as Record<string, Object | null>);
  const modules = compiled['modules'] as Array<Object> | null;
  let fixtureJs: string | null = null;
  if (compiled['internalError'] === null && modules !== null) {
    fixtureJs = assembleFixture(assets, modules);
  }
  return '{"stage":"compiled","result":' + JSON.stringify({
    source: gen['source'], augmentation: gen['augmentation'],
    profile: compiled['profile'], diagnostics: compiled['diagnostics'],
    modules: modules, internalError: compiled['internalError'],
    fixtureJs: fixtureJs
  }) + '}';
}
