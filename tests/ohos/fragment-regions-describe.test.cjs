'use strict';
// The OHOS DEAL-region description prerequisite must expose the same parsed
// facts and exact source diagnostics as the canonical Java FragmentRegions
// mechanism. Only the four DEAL facts are produced here; the fixed valid view
// lets the unchanged Java mechanism run its complete describe entry point.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const embedding = path.resolve(__dirname, '../..');

function selectedRoot(envNames, dependencyName, siblingName, marker) {
  for (const name of envNames) {
    const value = process.env[name];
    if (value) {
      const root = fs.realpathSync(value);
      assert.ok(fs.existsSync(path.join(root, marker)), name + ' lacks ' + marker);
      return root;
    }
  }
  for (const candidate of [path.join(embedding, 'dependencies', dependencyName),
    path.resolve(embedding, '..', siblingName)]) {
    if (fs.existsSync(path.join(candidate, marker))) return fs.realpathSync(candidate);
  }
  throw new Error('Set DEAL_ROOT/DEAL_UI_ROOT or DEAL_NATIVE_COMPILER_ROOT/DEAL_NATIVE_UI_ROOT');
}

const deal = selectedRoot(['DEAL_NATIVE_COMPILER_ROOT', 'DEAL_ROOT'], 'deal', 'deal',
  'arkts/src/parser/syntax-source.ets');
const ui = selectedRoot(['DEAL_NATIVE_UI_ROOT', 'DEAL_UI_ROOT'], 'deal-ui', 'ui',
  'src/main/java/deal/ui/UiParser.java');
assert.ok(fs.existsSync(path.join(deal, 'arkts/src/lexer/lexer.ets')));
assert.ok(fs.existsSync(path.join(deal, 'arkts/src/parser/type-spelling.ets')));
assert.ok(fs.existsSync(path.join(deal, 'deal/lexer/Lexer.java')));
assert.ok(fs.existsSync(path.join(deal, 'arkts/host-loader.cjs')));
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));

const filename = path.join(embedding, 'ohos/embedding/src/main/ets/syntax/FragmentRegionsDescribe.ets');
const moduleRecord = { exports: {} };
vm.compileFunction(transpileSource(fs.readFileSync(filename, 'utf8'), filename),
  ['require', 'module', 'exports'])(specifier => {
  assert.ok(specifier.startsWith('../deal-compiler/'), specifier);
  return require(path.join(deal, 'arkts/src', specifier.slice('../deal-compiler/'.length) + '.ets'));
}, moduleRecord, moduleRecord.exports);
const { FragmentRegionsDescribe, FragmentSyntaxDiagnostic, FragmentSyntaxFault } = moduleRecord.exports;

const fixedValidView = 'import * as app from "./experience"; import * as ui from "./platform.dealui-pack"; '
  + 'export view Main(state: app.AppState): View { ui.Text(text: state.label) }';

function encodeUnits(text) {
  const buffer = Buffer.alloc(4 + text.length * 2);
  buffer.writeInt32BE(text.length, 0);
  for (let index = 0; index < text.length; index++) {
    buffer.writeUInt16BE(text.charCodeAt(index), 4 + index * 2);
  }
  return buffer;
}

let oracleWork;
function javaDescribe(classes, fields, functions) {
  if (!oracleWork) {
    oracleWork = fs.mkdtempSync('/tmp/opencode/fragment-regions-describe-');
    const sourcePath = deal + path.delimiter + path.join(ui, 'src/main/java');
    execFileSync('javac', ['--release', '21', '-proc:none', '-d', oracleWork, '-sourcepath', sourcePath,
      path.join(embedding, 'tools/FragmentRegions.java'),
      path.join(embedding, 'tools/FragmentSyntax.java'),
      path.join(__dirname, 'FragmentRegionsDescribeOracle.java')], {
      encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024,
    });
    process.once('exit', () => fs.rmSync(oracleWork, { recursive: true, force: true }));
  }
  const input = Buffer.concat([encodeUnits(classes), encodeUnits(fields), encodeUnits(functions),
    encodeUnits(fixedValidView)]);
  return JSON.parse(execFileSync('java', ['-cp', oracleWork, 'FragmentRegionsDescribeOracle'], {
    input, encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024,
  }));
}

function actualDescribe(classes, fields, functions) {
  try {
    const facts = FragmentRegionsDescribe.describe(classes, fields, functions);
    return { ok: JSON.parse(JSON.stringify(facts)) };
  } catch (error) {
    let type = typeof error;
    if (error instanceof FragmentSyntaxDiagnostic) type = 'FragmentSyntax$Diagnostic';
    else if (error instanceof FragmentSyntaxFault) type = 'FragmentSyntax$Fault';
    else if (error && error.constructor) type = error.constructor.name;
    return { error: error instanceof Error ? error.message : String(error), type };
  }
}

const describeCases = [
  ['canonical regions',
    'export class Row { id: string; optional?: number; }',
    'label: string = "Budget; 😀"; rows: Row[] = []; count: number = 0;',
    'export function title(state: AppState): string { return state.label; }'],
  ['imports, declarations and complex types',
    'import * as models from "domain";\nclass Row { id: string; tags: readonly (models.Tag | null)[]; '
      + 'count?: number; }\nexport class Empty {}\n',
    'rows: Row[] = [];\ncomputed: (row: Row) => string = (row: Row): string => row.id;\n'
      + 'tpl: string = `a ${1} 😀`;\nnested: (number[])[] = [[1, 2], []];\n'
      + 'qualified: models.Row | null | undefined = null;\n'
      + 'record: Record<string, unknown> = {a: "x; y", b: [1, 2]};\n',
    'import * as again from "again";\nexport function plain(a: number, b: string): boolean { return true; }\n'
      + 'export async function load(cb: (x: Missing) => Promise<Missing>): Promise<readonly Missing[]> '
      + '{ return cb(missing); }\n'],
  ['leading comment and CRLF fields', '',
    '// before 😀\r\nlabel: string = /* keep */ "Budget; 😀";\r\n  rows: Row[] = [\r\n  ];\r\n', ''],
  ['empty regions', '', '', ''],
  ['blank fields only', '', ' \t\n', ''],
  ['class field initializer rejected', 'export class Bad { value: number = 0; }', '', ''],
  ['class executable top-level declaration', 'let probe: number = 3;', '', ''],
  ['class executable top-level control statement', 'if (true) { }', '', ''],
  ['functions missing initializer expression', '', '',
    'export function bad(): number { let value: number = ; return 0; }'],
  ['functions invalid string escape', '', '', 'export function f(): string { return "\\q"; }'],
  ['functions unrecognized character', '', '', 'export function f(): number { return @; }'],
  ['functions multiple diagnostics share one retained excerpt', '', '',
    'export function bad(): number { let value: number = ; return @; }'],
  ['classes multiple diagnostics share one retained excerpt',
    'let a: number = ; let b: number = @;', '', ''],
  ['fields unbalanced closing brace', '', 'value: number = 3;}', ''],
  ['fields unbalanced closing paren', '', 'value: number = (3));', ''],
  ['fields unterminated declaration', '', 'value: number = 3', ''],
  ['fields missing initializer', '', 'value: number;', ''],
  ['fields missing field name', '', 'value = 3;', ''],
  ['fields trailing garbage', '', 'good: number = 1; garbage', ''],
  ['fields lexer error', '', 'value: number = @;', ''],
  ['fields double lexer error', '', 'value: number = @@;', ''],
  ['fields two lexer errors after valid field', '', 'ok: number = 1; bad: number = @@;', ''],
  ['fields invalid string escape', '', 'value: string = "\\q";', ''],
  ['fields malformed binary literal', '', 'value: number = 0b102;', ''],
  ['fields expression parse error', '', 'value: number = ;', ''],
  ['fields second expression parse error', '', 'good: number = 1; bad: number = ;', ''],
  ['fields CRLF lexer error', '', 'first: number = 1;\r\nsecond: number = @;\r\n', ''],
  ['fields comment-only unterminated', '', '// only comment', ''],
];

for (const [name, classes, fields, functions] of describeCases) {
  test('FragmentRegionsDescribe exact pinned Java parity: ' + name, () => {
    const expected = javaDescribe(classes, fields, functions);
    const actual = actualDescribe(classes, fields, functions);
    assert.deepEqual(actual, expected);
  });
}

function sourceBlock(message) {
  const at = message.indexOf('\nSOURCE ');
  assert.ok(at >= 0, 'Diagnostic retained no offending source: ' + message);
  return message.slice(at + 1);
}

function excerptText(message) {
  const block = sourceBlock(message);
  const at = block.indexOf('\n', block.indexOf(' UTF-16 ['));
  assert.ok(at >= 0, 'Diagnostic excerpt has no source text: ' + message);
  return block.slice(at + 1);
}

test('rejected field evidence retains the offending source across unrelated edits', () => {
  const stable = 'alpha: number = 1; beta: number = 2; gamma: number = 3; delta: number = 4; '
    + 'epsilon: number = 5; zeta: number = 6; value: number = 3;}';
  const shifted = 'pad: string = "x"; ' + stable;
  const changed = stable.replace('value: number = 3;}', 'value: number = 4;}');
  const rejected = source => {
    const outcome = actualDescribe('', source, '');
    assert.ok(outcome.error !== undefined, 'Malformed fields admitted');
    assert.equal(outcome.type, 'FragmentSyntax$Diagnostic');
    return outcome.error;
  };
  const retained = rejected(stable);
  const moved = rejected(shifted);
  const repaired = rejected(changed);
  assert.equal(excerptText(retained), excerptText(moved));
  assert.notEqual(excerptText(retained), excerptText(repaired));
  assert.deepEqual(actualDescribe('', stable, ''), javaDescribe('', stable, ''));
  assert.deepEqual(actualDescribe('', shifted, ''), javaDescribe('', shifted, ''));
  assert.deepEqual(actualDescribe('', changed, ''), javaDescribe('', changed, ''));
});
