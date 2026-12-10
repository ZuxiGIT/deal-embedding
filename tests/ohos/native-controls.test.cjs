'use strict';
// Host-only checks for painter choices, callbacks and the direct consumer fixture.
// The recorder observes ArkUI calls; it does not simulate ArkUI layout/state or production transport.
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { deal, embedding, read } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
const painterFile = path.join(embedding, 'ohos/embedding/src/main/ets/NativeTree.ets');
const fixtureFile = path.join(__dirname, 'fixtures/NativeControls.ets');
const raw = path.join(embedding, 'ohos/embedding/src/main/resources/rawfile/generated');

// Translate trailing builder blocks into callbacks, leaving painter control flow,
// modifier arguments, and actual event handlers intact for the recorder.
function hostComponent(file, marker, name, exports) {
  const source = read(file).replace(/^import .*;\n/gm, '');
  const start = source.indexOf('\n' + marker);
  assert.ok(start >= 0, 'expected a declarative component');
  let body = source.slice(start)
    .replace(/^@(?:Entry|Component)\n/gm, '')
    .replace(/(?:export )?struct /, 'class Host')
    .replace(/@(?:Prop|State|Watch\('[^']+'\)) /g, '');
  const container = /^( +)(Column|Row|Flex)\((.*)\) \{\n([\s\S]*?)^\1\}/gm;
  while (container.test(body)) {
    body = body.replace(container, (_block, indent, type, args, children) =>
      `${indent}buildContainer('${type}', ${args || 'undefined'}, () => {\n${children}${indent}})`);
    container.lastIndex = 0;
  }
  return transpileSource(source.slice(0, start) + body + `\n({ ${name}: Host${name}, ${exports} });`, file);
}

const painter = hostComponent(painterFile, '@Component', 'NativeTree', 'numberFieldPayload, numberFieldText');
const fixture = hostComponent(fixtureFile, '@Entry', 'NativeControls', 'panel');
const context = vm.createContext({});
vm.runInContext(read(path.join(raw, 'protocol.js')), context);
const protocol = context.ArkProtocol;
const native = vm.runInNewContext(painter);
const { panel } = vm.runInNewContext(fixture);
const adapterFile = path.join(embedding, 'ohos/embedding/src/main/ets/RendererEventPayload.ets');
const adapter = { exports: {} };
vm.compileFunction(transpileSource(read(adapterFile), adapterFile), ['module', 'exports'])(adapter, adapter.exports);
const { rendererEventPayload } = adapter.exports;

function recordPainter(tree) {
  const nodes = [];
  const events = [];
  const dispatch = (...args) => events.push(args);
  function record(type, value) {
    const node = { type, value, attrs: {} };
    nodes.push(node);
    const chain = new Proxy({}, { get: (_target, name) => arg => {
      node.attrs[name] = arg;
      return chain;
    } });
    return chain;
  }
  function paint(props) {
    const component = Object.assign(new NativeTree(), props);
    component.aboutToAppear();
    component.build();
    return { margin() {} };
  }
  const globals = {
    prop: protocol.prop, NativeTree: paint,
    Color: { Transparent: 'transparent' }, $r: name => name,
    HorizontalAlign: { Start: 'start', Center: 'center', End: 'end' },
    FlexWrap: { Wrap: 'wrap' }, FlexAlign: { Center: 'center' }, ItemAlign: { Center: 'center' },
    buildContainer: (type, options, children) => {
      const chain = record(type, options);
      children();
      return chain;
    },
    ForEach: (items, build) => items.forEach(item => build(item)),
    Text: text => record('Text', text), Button: text => record('Button', text), Blank: () => record('Blank'),
    TextInput: options => record('TextInput', options), InputType: { Normal: 'normal' },
  };
  const { NativeTree } = vm.runInNewContext(painter, globals);
  if (tree !== undefined) {
    paint({ tree, version: 7, dispatch });
    return { nodes, events };
  }
  const { NativeControls } = vm.runInNewContext(fixture, {
    ...globals, rendererEventPayload,
    NativeTree: props => paint({ ...props, dispatch: (...args) => {
      dispatch(...args);
      props.dispatch(...args);
    } }),
  });
  const consumer = new NativeControls();
  function rebuild() {
    nodes.length = 0;
    consumer.build();
  }
  rebuild();
  return { nodes, events, rebuild };
}

function node(component, props = {}, children = []) {
  return { component: 'ui.' + component, structural: component, keyKind: 'none', keyNumber: 0, keyString: '',
    props: Object.entries(props).map(([name, value]) => ({ name,
      kind: name === 'onClick' ? 'action' : typeof value,
      stringValue: typeof value === 'string' ? value : '',
      numberValue: typeof value === 'number' ? value : 0,
      booleanValue: typeof value === 'boolean' ? value : false,
      actionSlot: name === 'onClick' ? value : -1, actionBindings: {} })), children };
}

test('NumberField accepts inclusive bounds and exact signed fractional drafts without snapping to step', () => {
  for (const [raw, want] of [['-10', -10], ['+10.', 10], ['-.375', -0.375], ['+0.125', 0.125], ['003.50', 3.5]]) {
    assert.equal(native.numberFieldPayload(raw, -10, 10), want, raw);
  }
});

test('NumberField does not dispatch incomplete, nondecimal, out-of-range or nonfinite drafts', () => {
  for (const raw of ['', '-', '+.', '.', '1.2.3', '1e0', '1,5', '7 °C', ' 3', '3\n', '0x3', '-10.01', '10.01',
    '9'.repeat(310)]) {
    assert.equal(native.numberFieldPayload(raw, -10, 10), null, JSON.stringify(raw));
  }
});

test('authoritative NumberField display is decimal and round-trips without presentation rounding', () => {
  for (const [value, want] of [[-1.23456789012345, '-1.23456789012345'], [-2.5e-8, '-0.000000025'],
    [1.25e21, '1250000000000000000000'], [0, '0']]) {
    const shown = native.numberFieldText(value);
    assert.equal(shown, want);
    assert.equal(native.numberFieldPayload(shown, value, value), value);
  }
});

test('Column and Text paint pack-v2 surface and display styles without an opt-in', () => {
  const tree = node('Column', { style: 'surface' }, [
    node('Text', { text: 'Current offset', style: 'display' })
  ]);
  const { nodes } = recordPainter(tree);
  assert.equal(nodes[0].value.space, 12);
  assert.equal(nodes[0].attrs.alignItems, 'start');
  assert.equal(nodes[0].attrs.padding, 16);
  assert.equal(nodes[0].attrs.backgroundColor, 'sys.color.background_secondary');
  assert.equal(nodes[1].value, 'Current offset');
  assert.equal(nodes[1].attrs.fontSize, 28);
  assert.equal(recordPainter(node('Text', { text: 'Pack only' })).nodes[0].value, 'Pack only');
});

test('Column applies declared spacing and alignment and falls back to default', () => {
  for (const [style, gap, align] of [['', 12, 'start'], ['unknown', 12, 'start'],
    ['compact', 4, 'start'], ['spacious', 24, 'start'], ['center', 12, 'center'], ['end', 12, 'end']]) {
    const tree = node('Column', style === '' ? {} : { style });
    const column = recordPainter(tree).nodes[0];
    assert.equal(column.value.space, gap, style);
    assert.equal(column.attrs.alignItems, align, style);
    assert.equal(column.attrs.padding, 0, style);
  }
});

test('Button dispatches numeric value and defaults to zero', () => {
  for (const value of [-3.75, undefined]) {
    const props = { text: 'Apply', onClick: 12, ...(value === undefined ? {} : { value }) };
    const { nodes: [button], events } = recordPainter(node('Button', props));
    assert.equal(button.type, 'Button');
    assert.equal(button.attrs.enabled, true);
    assert.equal(button.attrs.accessibilityText, 'Apply');
    button.attrs.onClick();
    assert.deepEqual(events, [[12, 7, value ?? 0]]);
  }
});

test('disabled and actionless Buttons produce no action', () => {
  const disabled = recordPainter(node('Button', { text: 'Apply', enabled: false, onClick: 12 }));
  assert.equal(disabled.nodes[0].attrs.enabled, false);
  disabled.nodes[0].attrs.onClick();
  assert.deepEqual(disabled.events, []);
  const actionless = recordPainter(node('Button', { text: 'Apply' }));
  actionless.nodes[0].attrs.onClick();
  assert.deepEqual(actionless.events, []);
});

test('Button renders and dispatches regardless of its accessibility label', () => {
  const tree = node('Button', { text: 'Apply', accessibilityLabel: 'auto-run', value: 4, onClick: 12 });
  const { nodes: [button], events } = recordPainter(tree);
  assert.equal(button.type, 'Button');
  assert.equal(button.attrs.accessibilityText, 'auto-run');
  button.attrs.onClick();
  assert.deepEqual(events, [[12, 7, 4]]);
});

test('non-migrated action controls retain their existing behavior', () => {
  for (const component of ['PrimaryAction', 'SecondaryAction']) {
    assert.equal(recordPainter(node(component, { accessibilityLabel: 'auto-run' })).nodes[0].type, 'Blank');
    const action = recordPainter(node(component, { text: 'Apply', onClick: 13 }));
    action.nodes[0].attrs.onClick();
    assert.deepEqual(action.events, [[13, 7, null]]);
  }
});

test('nested Buttons use the same callback contract in every recursive container', () => {
  for (const component of ['Column', 'Row', 'Card', 'Section', 'KeyedList', 'Comparison']) {
    const tree = node(component, {}, [node('Button', { text: 'Apply', value: 8, onClick: 12 })]);
    const { nodes, events } = recordPainter(tree);
    const button = nodes.find(entry => entry.type === 'Button');
    assert.ok(button, component);
    button.attrs.onClick();
    assert.deepEqual(events, [[12, 7, 8]], component);
  }
});

test('direct consumer fixture renders all controls and dispatches ordinary field and button callbacks', () => {
  const { nodes, events } = recordPainter();
  assert.ok(nodes.some(entry => entry.type === 'Text' && entry.value === 'Temperature adjustment'));
  const input = nodes.find(entry => entry.type === 'TextInput');
  assert.ok(input);
  assert.equal(input.value.text, '1.25');
  assert.equal(input.attrs.accessibilityText, 'Offset (°C)');
  input.attrs.onChange('1.25'); // Native echo of the authoritative value.
  input.attrs.onChange('-');
  input.attrs.onChange('-10.01');
  assert.deepEqual(events, []);
  input.attrs.onChange('-.375');
  nodes.find(entry => entry.type === 'Button').attrs.onClick();
  assert.deepEqual(events, [[11, 1, -0.375], [12, 1, -3.75]]);
});

test('fixture converts native events at its receiver boundary and reflects the accepted value', () => {
  const { nodes, events, rebuild } = recordPainter();
  const input = nodes.find(entry => entry.type === 'TextInput');
  const button = nodes.find(entry => entry.type === 'Button');
  input.attrs.onChange('-.375');
  rebuild();
  assert.equal(nodes.find(entry => entry.type === 'TextInput').value.text, '-0.375');
  assert.ok(nodes.some(entry => entry.type === 'Text' && entry.value === 'Current offset: -0.375 °C'));
  // A callback from the previous snapshot cannot replace the accepted value.
  button.attrs.onClick();
  rebuild();
  assert.equal(nodes.find(entry => entry.type === 'TextInput').value.text, '-0.375');
  nodes.find(entry => entry.type === 'Button').attrs.onClick();
  rebuild();
  assert.equal(nodes.find(entry => entry.type === 'TextInput').value.text, '-3.75');
  assert.ok(nodes.some(entry => entry.type === 'Text' && entry.value === 'Current offset: -3.75 °C'));
  assert.deepEqual(events, [[11, 1, -0.375], [12, 1, -3.75], [12, 2, -3.75]]);
});

test('ordinary consumer fixture is accepted by the shared pack-v2 renderer-input mechanism', () => {
  const root = path.join(embedding, 'ohos/embedding/src/main/resources/rawfile/generated');
  const context = vm.createContext({});
  vm.runInContext(read(path.join(root, 'protocol.js')), context);
  const api = context.ArkProtocol;
  const projections = new Map(api.RENDERER_PROJECTIONS.map(name => [name, read(path.join(root, name))]));
  vm.runInContext(api.rendererContractScript('screen', projections), context);
  for (const name of api.RENDERER_BINDINGS) vm.runInContext(read(path.join(root, name)), context);
  assert.equal(context.validateRendererValues(panel(1.25, 'Current offset: 1.25 °C')), true);
  assert.equal(context.validateRendererValues(panel(-3.75, 'Current offset: -3.75 °C')), true);
});
