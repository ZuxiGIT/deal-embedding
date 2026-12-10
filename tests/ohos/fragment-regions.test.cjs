'use strict';
// The OHOS append mechanism must preserve every UTF-16 source unit and reject
// malformed roots exactly as the canonical Java mechanism does. The Java side is
// only an external oracle; no demo checkout is read and nothing is packaged.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { deal, embedding, ui } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));

const canonical = name => require(path.join(deal, 'arkts/src', name + '.ets'));
const { UiParser } = canonical('dealui/parser');
const { UiDiagnostic } = canonical('dealui/diagnostic');
const filename = path.join(embedding, 'ohos/embedding/src/main/ets/syntax/FragmentRegions.ets');
// These are the exact admitted DEAL/UI roots selected by dependencies.py. The
// oracle compiles from their Java sources; a prior build tree is never trusted.
for (const root of [deal, ui]) assert.equal(fs.realpathSync(root), root);
assert.ok(fs.existsSync(path.join(deal, 'deal/lexer/Lexer.java')));
assert.ok(fs.existsSync(path.join(ui, 'src/main/java/deal/ui/UiParser.java')));

function offset(source, line, column) {
  let position = 0;
  for (let current = 1; current < line; current++) {
    const next = source.indexOf('\n', position);
    assert.notEqual(next, -1, 'Parser line must exist in the source');
    position = next + 1;
  }
  return position + column - 1;
}

function appendHarness(overrides = {}) {
  const moduleRecord = { exports: {} };
  vm.compileFunction(transpileSource(fs.readFileSync(filename, 'utf8'), filename),
    ['require', 'module', 'exports'])(specifier => {
    assert.ok(specifier.startsWith('../deal-compiler/'));
    return overrides[specifier] || canonical(specifier.slice('../deal-compiler/'.length));
  }, moduleRecord, moduleRecord.exports);
  return moduleRecord.exports.FragmentRegions;
}

const { appendViewNodes } = appendHarness();

// The Java oracle compiles the unchanged mechanism and the compiler classes it
// names from the exact admitted DEAL/UI source trees. This deliberately does not
// read a prior library build tree or any other cached build output.
let oracleWork;
function javaAppend(source, nodes) {
  if (!oracleWork) {
    oracleWork = fs.mkdtempSync('/tmp/opencode/fragment-regions-append-');
    const sourcePath = deal + path.delimiter + path.join(ui, 'src/main/java');
    execFileSync('javac', ['--release', '21', '-proc:none', '-d', oracleWork, '-sourcepath', sourcePath,
      path.join(embedding, 'tools/FragmentRegions.java'),
      path.join(embedding, 'tools/FragmentSyntax.java'),
      path.join(embedding, 'tests/tools/fixtures/FragmentRegionsAppendOracle.java')], {
      encoding: 'utf8', timeout: 120000,
    });
    process.once('exit', () => fs.rmSync(oracleWork, { recursive: true, force: true }));
  }
  // DataOutput-compatible UTF-16 transport keeps even lone surrogate units exact.
  const encoded = text => {
    const buffer = Buffer.alloc(4 + text.length * 2);
    buffer.writeInt32BE(text.length);
    for (let index = 0; index < text.length; index++) buffer.writeUInt16BE(text.charCodeAt(index), 4 + index * 2);
    return buffer;
  };
  return JSON.parse(execFileSync('java', ['-cp', oracleWork, 'FragmentRegionsAppendOracle'], {
    input: Buffer.concat([encoded(source), encoded(nodes)]), encoding: 'utf8', timeout: 120000,
  }));
}

function rejection(source, nodes) {
  try { appendViewNodes(source, nodes); } catch (error) {
    if (error instanceof UiDiagnostic) {
      return { message: error.message, code: error.code, file: error.file,
        line: error.line, column: error.column, endLine: error.endLine, endColumn: error.endColumn };
    }
    return { message: error.message };
  }
  assert.fail('Malformed append was admitted');
}

const imports = 'import * as p from "./platform.dealui-pack";\r\n';
const appendedNodes = 'p.Text(text: "new 😀");\r\n';
const appendCases = [
  ['empty child block', imports + '// @ui-root\nexport view Main(): View { p.Column() {} }'],
  ['nested braces, comments, emoji, CRLF and semicolon',
    '// 😀\r\n' + imports + '// @ui-root\r\nexport view Main(): View { '
      + 'p.Column() /* { not a block } */ { p.Text(text: "😀 };") } ; } // tail\r\n'],
  ['delegated root preserves call semicolon', imports + 'import * as fragment from "./fragment.dealui";\r\n'
    + '// @ui-root\nexport view Main(state: app.AppState): View { fragment.Main(state: state); }\r\n'],
  ['first exact pack alias, not similar import', 'import * as wrong from "./other.dealui-pack";\n'
    + 'import * as chosen from "./platform.dealui-pack";\n'
    + 'import * as later from "./platform.dealui-pack";\n'
    + '// @ui-root\nexport view Main(): View { fragment.Main() }'],
  ['only root changes among multiple views', imports + 'export view Helper(): View { p.Column() {} }\n'
    + '// @ui-root\nexport view Main(): View { p.Column() {} }\n'
    + 'export view Last(): View { p.Text(text: "untouched") }'],
  ['block does not require pack import', '// @ui-root\nexport view Main(): View { p.Column() {} }'],
  ['lone UTF-16 units remain untouched in comments', '// lone \ud800 and \udfff\n' + imports
    + '// @ui-root\nexport view Main(): View { p.Column() {} }'],
];
for (const [name, source] of appendCases) {
  test('appendViewNodes exact pinned Java parity: ' + name, () => {
    const expected = javaAppend(source, appendedNodes);
    assert.ok(Object.hasOwn(expected, 'result'), JSON.stringify(expected));
    const result = appendViewNodes(source, appendedNodes);
    assert.equal(result, expected.result, 'Every UTF-16 code unit must match');
    assert.deepEqual(Buffer.from(result, 'utf16le'), Buffer.from(expected.result, 'utf16le'));
    UiParser.parseViews('experience.dealui', result);
  });
}

test('appendViewNodes preserves exact prefix/suffix at the parsed insertion boundary', () => {
  const source = appendCases[1][1];
  const block = UiParser.parseViews('experience.dealui', source).views[0].nodes[0].childBlock;
  const at = offset(source, block.endLine, block.endColumn);
  const result = appendViewNodes(source, appendedNodes);
  assert.equal(result.slice(0, at), source.slice(0, at));
  assert.equal(result.slice(at, at + 1 + appendedNodes.length), '\n' + appendedNodes);
  assert.equal(result.slice(at + 1 + appendedNodes.length), source.slice(at));
});

test('appendViewNodes delegates to the existing pack alias and wraps the inclusive call span', () => {
  const source = appendCases[3][1];
  const result = appendViewNodes(source, appendedNodes);
  assert.ok(result.includes('chosen.Column() {\nfragment.Main()\n' + appendedNodes + '}\n'));
  assert.ok(!result.includes('wrong.Column()'));
  assert.ok(!result.includes('later.Column()'));
});

const badAppends = [
  ['zero roots', 'export view Main(): View { p.Column() {} }', 'Expected one root view'],
  ['two roots', '// @ui-root\nexport view A(): View { p.Column() {} }\n'
    + '// @ui-root\nexport view B(): View { p.Column() {} }', 'Expected one root view'],
  ['empty root', '// @ui-root\nexport view Main(): View {}', 'Expected one root view call'],
  ['multiple root nodes', '// @ui-root\nexport view Main(): View { p.Column() {} p.Text(text: "x") }',
    'Expected one root view call'],
  ['structural root instead of call', '// @ui-root\nexport view Main(): View { When(true) { p.Column() {} } }',
    'Expected one root view call'],
  ['delegated root without pack import', '// @ui-root\nexport view Main(): View { fragment.Main() }',
    'Missing UI pack import'],
  // The current ArkTS and JVM UI parsers report the same EOF diagnosis at the
  // same start location but disagree on the inclusive end column: ArkTS 40,
  // JVM 39. Assert that exact difference; do not normalize any other field.
  ['unterminated root block', imports + '// @ui-root\nexport view Main(): View { p.Column() {', null, false],
];
for (const [name, source, message, exact = true] of badAppends) {
  test('appendViewNodes pinned Java rejection parity: ' + name, () => {
    const actual = rejection(source, appendedNodes);
    const expected = javaAppend(source, appendedNodes);
    if (exact) assert.deepEqual(actual, expected);
    else {
      assert.deepEqual(Object.keys(actual), Object.keys(expected));
      const { endColumn: actualEnd, ...actualStable } = actual;
      const { endColumn: expectedEnd, ...expectedStable } = expected;
      assert.deepEqual(actualStable, expectedStable);
      assert.equal(actualEnd, 40);
      assert.equal(expectedEnd, 39);
    }
    if (message) assert.equal(actual.message, message);
  });
}

test('appendViewNodes empty insertion still matches Java in both branches', () => {
  for (const source of [appendCases[0][1], appendCases[2][1]]) {
    assert.equal(appendViewNodes(source, ''), javaAppend(source, '').result);
  }
});

test('appendViewNodes reparses and rejects malformed inserted nodes in either branch', () => {
  for (const source of [appendCases[0][1], appendCases[2][1]]) {
    const nodes = 'p.Text(text: )';
    const actual = rejection(source, nodes);
    assert.equal(actual.file, 'experience.dealui');
    assert.deepEqual(actual, javaAppend(source, nodes));
  }
});

test('appendViewNodes validates canonical terminator metadata defensively', () => {
  // A valid strict parser cannot produce this state. Corrupt only its returned
  // span to exercise the defensive branch, not to manufacture production facts.
  const source = appendCases[0][1];
  for (const column of [1, source.length + 100]) {
    const module = UiParser.parseViews('experience.dealui', source);
    const call = module.views[0].nodes[0];
    call.childBlock = { endLine: 1, endColumn: column };
    const controlled = appendHarness({ '../deal-compiler/dealui/parser': {
      UiParser: { parseViews() { return module; } },
    } });
    assert.throws(() => controlled.appendViewNodes(source, appendedNodes),
      { message: 'Invalid root view terminator' });
  }
});
