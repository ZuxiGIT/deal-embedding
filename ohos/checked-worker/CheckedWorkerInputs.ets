// Bounded host-side construction of the immutable checked worker input document.
// It consumes only the exact packaged getCheckedInputs()/getCompileAssets() JSON
// and a supplied experience source pair. The compiler's own AST and closed module
// resolver decide import identity; this module does not discover files, infer
// aliases, register providers, admit an Experience or execute application code.
import { ImportDeclaration } from './deal-compiler/ast/nodes';
import { ClosedModuleResolver } from './deal-compiler/checker/module-resolver';
import { UiChecker } from './deal-compiler/dealui/checker';
import { Lexer } from './deal-compiler/lexer/lexer';
import { Parser } from './deal-compiler/parser/parser';
import { ModuleRegistry, ProjectModuleInput } from './deal-compiler/project/registry';

export const CHECKED_INPUTS_FORMAT: string = 'embedding-ohos-checked-inputs-v1';
export const CHECKED_APPLICATION_MODULE: string = 'experience';
export const CHECKED_APPLICATION_FILE: string = 'experience.deal';
export const CHECKED_APPLICATION_VIEW: string = 'experience.dealui';
const MAX_UNITS: number = 64;
const PROJECT_DECLARATION: RegExp = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*\.d\.deal$/;
const PROJECT_IMPLEMENTATION: RegExp = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*\.deal$/;
const IMPLEMENTATION_IDENTITY: RegExp = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const FRAMEWORK_NAME: RegExp = /^[A-Za-z0-9_.-]+$/;

function objectValue(value: Object | null, label: string): Record<string, Object | null> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected object: ' + label);
  }
  return value as Record<string, Object | null>;
}

function exactKeys(object: Record<string, Object | null>, keys: string[], label: string): void {
  const actual = Object.keys(object);
  if (actual.length !== keys.length) throw new Error('Unsupported field inventory: ' + label);
  for (let i = 0; i < actual.length; i++) {
    if (keys.indexOf(actual[i]) < 0) throw new Error('Unsupported field: ' + label + '.' + actual[i]);
  }
}

function requiredString(object: Record<string, Object | null>, key: string, label: string): string {
  const value = object[key];
  if (typeof value !== 'string' || value.length === 0) throw new Error('Expected nonempty string: ' + label);
  return value;
}

function pathPartsAreSafe(file: string): boolean {
  const parts = file.split('/');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === '.' || parts[i] === '..') return false;
  }
  return true;
}

function declarationPathIsSafe(file: string): boolean {
  return PROJECT_DECLARATION.test(file) && pathPartsAreSafe(file);
}

function implementationPathIsSafe(file: string): boolean {
  return PROJECT_IMPLEMENTATION.test(file) && !file.endsWith('.d.deal') && pathPartsAreSafe(file);
}

function recordOf<T>(entries: Map<string, T>): Record<string, T> {
  const result: Record<string, T> = {};
  entries.forEach((value: T, key: string) => {
    // Do not let a supplied key change the identity of an ordinary JSON record.
    if (result[key] !== undefined) throw new Error('Unsupported descriptor key: ' + key);
    result[key] = value;
  });
  return result;
}

function nestedRecord(entries: Map<string, Map<string, string>>): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {};
  entries.forEach((value: Map<string, string>, key: string) => {
    if (result[key] !== undefined) throw new Error('Unsupported import file: ' + key);
    result[key] = recordOf(value);
  });
  return result;
}

class CheckedInputs {
  readonly declarations: Map<string, string>;
  readonly files: Map<string, string>;
  readonly implementations: Map<string, string>;
  readonly implementationFiles: Map<string, string>;

  constructor(declarations: Map<string, string>, files: Map<string, string>,
              implementations: Map<string, string>, implementationFiles: Map<string, string>) {
    this.declarations = declarations;
    this.files = files;
    this.implementations = implementations;
    this.implementationFiles = implementationFiles;
  }
}

class CompileAssets {
  readonly pack: string;
  readonly framework: Map<string, string>;

  constructor(pack: string, framework: Map<string, string>) {
    this.pack = pack;
    this.framework = framework;
  }
}

// Explicit module-scope dependencies for import-target construction. Dynamic
// ArkTS 1.1 does not accept a nested helper function, so the builder passes
// this selection record to a module-level function instead of closing over
// builder locals.
class ImportSelection {
  readonly importTargets: Map<string, Map<string, string>>;
  readonly checked: CheckedInputs;
  readonly resolver: ModuleRegistry;
  readonly implementationFiles: Map<string, string>;

  constructor(importTargets: Map<string, Map<string, string>>, checked: CheckedInputs,
              resolver: ModuleRegistry, implementationFiles: Map<string, string>) {
    this.importTargets = importTargets;
    this.checked = checked;
    this.resolver = resolver;
    this.implementationFiles = implementationFiles;
  }
}

function readCheckedInputs(text: string): CheckedInputs {
  const root = objectValue(JSON.parse(text) as Object | null, 'checked inputs');
  exactKeys(root, ['application', 'externals', 'format', 'implementations'], 'checked inputs');
  if (root['format'] !== CHECKED_INPUTS_FORMAT) throw new Error('Unsupported checked input format');
  const application = objectValue(root['application'], 'checked application');
  exactKeys(application, ['module', 'source', 'view'], 'checked application');
  if (application['module'] !== CHECKED_APPLICATION_MODULE
      || application['source'] !== CHECKED_APPLICATION_FILE
      || application['view'] !== CHECKED_APPLICATION_VIEW) {
    throw new Error('Unsupported checked application identity');
  }
  const supplied = objectValue(root['externals'], 'checked externals');
  const declarations = new Map<string, string>();
  const files = new Map<string, string>();
  const usedFiles = new Set<string>();
  for (const specifier of Object.keys(supplied)) {
    if (specifier.length === 0 || specifier.startsWith('std/')) {
      throw new Error('Unsupported checked declaration specifier: ' + specifier);
    }
    const item = objectValue(supplied[specifier], 'checked declaration ' + specifier);
    exactKeys(item, ['file', 'path', 'sha256', 'sourceText'], 'checked declaration ' + specifier);
    const file = requiredString(item, 'file', 'checked declaration file');
    requiredString(item, 'path', 'checked declaration path');
    requiredString(item, 'sha256', 'checked declaration digest');
    const source = requiredString(item, 'sourceText', 'checked declaration source');
    if (!declarationPathIsSafe(file) || usedFiles.has(file)) {
      throw new Error('Unsupported checked declaration file: ' + file);
    }
    usedFiles.add(file);
    declarations.set(specifier, source);
    files.set(specifier, file);
  }
  if (declarations.size === 0) throw new Error('Missing checked declaration closure');
  const suppliedImplementations = objectValue(root['implementations'], 'checked implementations');
  const implementations = new Map<string, string>();
  const implementationFiles = new Map<string, string>();
  for (const identity of Object.keys(suppliedImplementations)) {
    if (!IMPLEMENTATION_IDENTITY.test(identity) || declarations.has(identity)) {
      throw new Error('Unsupported checked implementation identity: ' + identity);
    }
    const item = objectValue(suppliedImplementations[identity], 'checked implementation ' + identity);
    exactKeys(item, ['file', 'path', 'sha256', 'sourceText'], 'checked implementation ' + identity);
    const file = requiredString(item, 'file', 'checked implementation file');
    requiredString(item, 'path', 'checked implementation path');
    requiredString(item, 'sha256', 'checked implementation digest');
    const source = requiredString(item, 'sourceText', 'checked implementation source');
    if (!implementationPathIsSafe(file) || usedFiles.has(file)) {
      throw new Error('Unsupported checked implementation file: ' + file);
    }
    usedFiles.add(file);
    implementations.set(identity, source);
    implementationFiles.set(identity, file);
  }
  if (implementations.size === 0) throw new Error('Missing checked implementation closure');
  return new CheckedInputs(declarations, files, implementations, implementationFiles);
}

function readCompileAssets(text: string): CompileAssets {
  const root = objectValue(JSON.parse(text) as Object | null, 'compile assets');
  // The passive getCompileAssets() accessor appends the runtime host-declaration
  // map to the packaged four-field constant. This capability-free lane supplies
  // its fixed declarations through getCheckedInputs(), so registered host
  // declarations are not silently ignored or merged.
  exactKeys(root, ['framework', 'hostDecls', 'pack', 'runtime', 'std'], 'compile assets');
  const pack = requiredString(root, 'pack', 'compile assets pack');
  requiredString(root, 'runtime', 'compile assets runtime');
  objectValue(root['std'], 'compile assets std');
  const hostDeclarations = objectValue(root['hostDecls'], 'compile assets host declarations');
  if (Object.keys(hostDeclarations).length !== 0) {
    throw new Error('Unsupported compile assets host declarations');
  }
  const supplied = objectValue(root['framework'], 'compile assets framework');
  const framework = new Map<string, string>();
  for (const name of Object.keys(supplied)) {
    if (!FRAMEWORK_NAME.test(name) || name === '.' || name === '..' || framework.has(name)) {
      throw new Error('Unsupported framework name: ' + name);
    }
    framework.set(name, requiredString(supplied, name, 'framework ' + name));
  }
  if (framework.size === 0) throw new Error('Missing framework source closure');
  return new CompileAssets(pack, framework);
}

// Parse an implementation or declaration unit exactly as the checked worker does.
// Unsupported syntax is refused here because import identity cannot be selected.
function importsOf(source: string, file: string, declaration: boolean): string[] {
  const masked = UiChecker.parserSource(source);
  if (declaration && masked !== source) {
    throw new Error('Unsupported UI annotation in supplied declaration: ' + file);
  }
  const lexed = new Lexer(masked, file, false, true).tokenize();
  const parsed = new Parser(lexed.tokens, file, lexed.directiveEvents, true).parse();
  if (lexed.diagnostics.length !== 0 || parsed.diagnostics.length !== 0) {
    throw new Error('Unsupported checked source syntax: ' + file);
  }
  const imports: string[] = [];
  for (const statement of parsed.program.statements) {
    if (statement instanceof ImportDeclaration) imports.push(statement.modulePath);
  }
  return imports;
}

function addImportTargets(selection: ImportSelection, file: string, provider: string,
                          source: string, declaration: boolean): void {
  if (selection.importTargets.has(file)) throw new Error('Duplicate checked source file: ' + file);
  const targets = new Map<string, string>();
  for (const raw of importsOf(source, file, declaration)) {
    let target: string | null = null;
    if (selection.checked.files.has(raw)) {
      // An exact external key is selected without consulting the implementation layout.
      target = selection.checked.files.get(raw) as string;
    } else if (declaration) {
      throw new Error('Unsupported declaration import: ' + file + ' -> ' + raw);
    } else if (raw.startsWith('std/')) {
      throw new Error('Unsupported stdlib import: ' + file + ' -> ' + raw);
    } else {
      const selected = selection.resolver.resolveSpecifier(raw, provider);
      if (selected === null || !selection.implementationFiles.has(selected)) {
        throw new Error('Unsupported import: ' + file + ' -> ' + raw);
      }
      target = selection.implementationFiles.get(selected) as string;
    }
    if (target === null || target.length === 0) {
      throw new Error('Unsupported import: ' + file + ' -> ' + raw);
    }
    targets.set(raw, target);
  }
  selection.importTargets.set(file, targets);
}

// Build the exact JSON string the existing opt-in checked worker consumes as its
// `assets` field. `checkedInputsJson` is getCheckedInputs(); `compileAssetsJson`
// is getCompileAssets(); the pair is the caller-supplied experience source.
export function buildCheckedWorkerInputs(checkedInputsJson: string, compileAssetsJson: string,
                                        deal: string, dealui: string): string {
  if (deal.length === 0 || dealui.length === 0) {
    throw new Error('Expected a nonempty experience source pair');
  }
  const checked = readCheckedInputs(checkedInputsJson);
  const assets = readCompileAssets(compileAssetsJson);
  if (1 + assets.framework.size + checked.declarations.size + checked.implementations.size > MAX_UNITS) {
    throw new Error('Checked worker unit inventory exceeds limit');
  }

  const frameworkFiles = new Map<string, string>();
  const implementationFiles = new Map<string, string>();
  const implementationInputs: ProjectModuleInput[] = [];
  const usedFiles = new Set<string>();
  implementationFiles.set(CHECKED_APPLICATION_MODULE, CHECKED_APPLICATION_FILE);
  usedFiles.add(CHECKED_APPLICATION_FILE);
  checked.files.forEach((file: string) => {
    if (usedFiles.has(file)) throw new Error('Unsupported checked file: ' + file);
    usedFiles.add(file);
  });
  implementationInputs.push(new ProjectModuleInput(CHECKED_APPLICATION_MODULE,
    UiChecker.parserSource(deal), CHECKED_APPLICATION_FILE));
  checked.implementations.forEach((source: string, identity: string) => {
    const file = checked.implementationFiles.get(identity) as string;
    if (identity === CHECKED_APPLICATION_MODULE || implementationFiles.has(identity)
        || checked.declarations.has(identity) || usedFiles.has(file)
        || file === CHECKED_APPLICATION_FILE) {
      throw new Error('Unsupported checked implementation unit: ' + identity);
    }
    implementationFiles.set(identity, file);
    usedFiles.add(file);
    implementationInputs.push(new ProjectModuleInput(identity, UiChecker.parserSource(source), file));
  });
  assets.framework.forEach((source: string, name: string) => {
    const file = 'ui/' + name + '.deal';
    const provider = 'ui.' + name;
    if (file === CHECKED_APPLICATION_FILE || implementationFiles.has(provider)
        || frameworkFiles.has(name) || usedFiles.has(file)) {
      throw new Error('Unsupported framework unit: ' + name);
    }
    implementationFiles.set(provider, file);
    frameworkFiles.set(name, file);
    usedFiles.add(file);
    implementationInputs.push(new ProjectModuleInput(provider, UiChecker.parserSource(source), file));
  });
  const resolver = new ModuleRegistry(implementationInputs, 'src',
    new ClosedModuleResolver(), null, null, false);

  const importTargets = new Map<string, Map<string, string>>();
  const selection = new ImportSelection(importTargets, checked, resolver, implementationFiles);
  addImportTargets(selection, CHECKED_APPLICATION_FILE, CHECKED_APPLICATION_MODULE, deal, false);
  frameworkFiles.forEach((file: string, name: string) => {
    addImportTargets(selection, file, 'ui.' + name, assets.framework.get(name) as string, false);
  });
  checked.implementations.forEach((source: string, identity: string) => {
    addImportTargets(selection, checked.implementationFiles.get(identity) as string,
      identity, source, false);
  });
  checked.declarations.forEach((source: string, specifier: string) => {
    addImportTargets(selection, checked.files.get(specifier) as string, specifier, source, true);
  });

  const modules = new Map<string, string>();
  modules.set(CHECKED_APPLICATION_MODULE, deal);
  const sourceFiles = new Map<string, string>();
  sourceFiles.set(CHECKED_APPLICATION_MODULE, CHECKED_APPLICATION_FILE);
  frameworkFiles.forEach((file: string, name: string) => {
    modules.set('ui.' + name, assets.framework.get(name) as string);
    sourceFiles.set('ui.' + name, file);
  });
  checked.implementations.forEach((source: string, identity: string) => {
    modules.set(identity, source);
    sourceFiles.set(identity, checked.implementationFiles.get(identity) as string);
  });
  // The generated entry may construct a host nominal declared by any supplied
  // declaration. Unused entries create no import; used ones need the exact
  // application specifier that selected the defining file.
  const entryDeclarations = new Map<string, string>();
  checked.files.forEach((file: string, specifier: string) => {
    entryDeclarations.set(file, specifier);
  });
  return JSON.stringify({
    modules: recordOf(modules),
    sourceFiles: recordOf(sourceFiles),
    externals: recordOf(checked.declarations),
    externalSourceFiles: recordOf(checked.files),
    frameworkModules: recordOf(frameworkFiles),
    importTargets: nestedRecord(importTargets),
    entryDeclarationSpecifiers: recordOf(entryDeclarations),
    pack: assets.pack
  });
}
