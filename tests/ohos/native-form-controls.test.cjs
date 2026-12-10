'use strict';
// Host-only checks for the pack-v2 TextField, Toggle and Checkbox painters.
// The recorder observes ArkUI calls; it does not simulate ArkUI layout/state or
// production transport. Draft reconciliation is exercised on one painter instance.
// TextField pattern feedback is deferred: this painter never evaluates an
// app-authored pattern, and the deferred case below pins that absence.
// TextField keyboard hints also defer parity: only Normal input is used because
// the other OHOS InputType values restrict or mask literal text.
// This file runs through the host recorder only; the preload runner used in
// this lane is host-only evidence, not production admission.
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { deal, embedding, read } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
const painterFile = path.join(embedding, 'ohos/embedding/src/main/ets/NativeTree.ets');
const fixtureFile = path.join(__dirname, 'fixtures/NativeFormControls.ets');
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

const painter = hostComponent(painterFile, '@Component', 'NativeTree',
  'textFieldEmail, textFieldRule');
const fixture = hostComponent(fixtureFile, '@Entry', 'NativeFormControls', 'panel');

const protocol = (() => {
  const context = vm.createContext({});
  vm.runInContext(read(path.join(raw, 'protocol.js')), context);
  return context.ArkProtocol;
})();

const adapterFile = path.join(embedding, 'ohos/embedding/src/main/ets/RendererEventPayload.ets');
const adapter = { exports: {} };
vm.compileFunction(transpileSource(read(adapterFile), adapterFile), ['module', 'exports'])(adapter, adapter.exports);
const { rendererEventPayload } = adapter.exports;

function record(type, value, nodes) {
  const node = { type, value, attrs: {} };
  nodes.push(node);
  const chain = new Proxy({}, { get: (_target, name) => arg => {
    node.attrs[name] = arg;
    return chain;
  } });
  return chain;
}

function environment(nodes, events) {
  const dispatch = (...args) => events.push(args);
  const globals = {
    prop: protocol.prop,
    Color: { Transparent: 'transparent' }, $r: name => name,
    HorizontalAlign: { Start: 'start', Center: 'center', End: 'end' },
    VerticalAlign: { Top: 'top', Center: 'center', Bottom: 'bottom' },
    FlexWrap: { Wrap: 'wrap' }, FlexAlign: { Center: 'center' }, ItemAlign: { Center: 'center' },
    buildContainer: (type, options, children) => {
      const chain = record(type, options, nodes);
      children();
      return chain;
    },
    ForEach: (items, build) => items.forEach(item => build(item)),
    Text: text => record('Text', text, nodes), Button: text => record('Button', text, nodes),
    Blank: () => record('Blank', undefined, nodes),
    TextInput: options => record('TextInput', options, nodes),
    TextArea: options => record('TextArea', options, nodes),
    Toggle: options => record('Toggle', options, nodes),
    Checkbox: () => record('Checkbox', undefined, nodes),
    ToggleType: { Switch: 'switch' },
    InputType: {
      Normal: 'normal', Number: 'number', NUMBER_DECIMAL: 'decimal', Email: 'email',
      PhoneNumber: 'phone', Password: 'password', URL: 'url'
    }
  };
  const context = vm.createContext(globals);
  const module = vm.runInContext(painter, context);
  return { ...module, globals, context, dispatch };
}

function painterFactory(nodes, events) {
  const environmentValue = environment(nodes, events);
  const NativeTree = environmentValue.NativeTree;
  const paint = props => {
    const component = Object.assign(new NativeTree(), props);
    component.aboutToAppear();
    component.build();
    return component;
  };
  // Recursive container calls reuse the painter rather than the fixture wrapper.
  environmentValue.globals.NativeTree = paint;
  return { ...environmentValue, NativeTree, paint };
}

function paintTree(tree) {
  const nodes = [];
  const events = [];
  const environmentValue = painterFactory(nodes, events);
  const component = environmentValue.paint({ tree, version: 7, dispatch: environmentValue.dispatch });
  return { ...environmentValue, nodes, events, component };
}

function persistentTree(tree) {
  const nodes = [];
  const events = [];
  const environmentValue = painterFactory(nodes, events);
  const component = Object.assign(new environmentValue.NativeTree(), {
    tree, version: 7, dispatch: environmentValue.dispatch
  });
  component.aboutToAppear();
  const render = () => {
    nodes.length = 0;
    component.build();
  };
  render();
  return {
    component, nodes, events, render,
    update: next => {
      component.tree = next;
      component.syncDrafts();
      render();
    }
  };
}

function recordFixture() {
  const nodes = [];
  const events = [];
  const environmentValue = painterFactory(nodes, events);
  const module = vm.runInNewContext(fixture, {
    ...environmentValue.globals,
    rendererEventPayload,
    NativeTree: props => environmentValue.paint({
      ...props,
      dispatch: (...args) => {
        events.push(args);
        props.dispatch(...args);
      }
    })
  });
  const consumer = new module.NativeFormControls();
  const rebuild = () => {
    nodes.length = 0;
    consumer.build();
  };
  rebuild();
  return { ...environmentValue, nodes, events, consumer, panel: module.panel, rebuild };
}

function node(component, props = {}, children = []) {
  return { component: 'ui.' + component, structural: component, keyKind: 'none', keyNumber: 0, keyString: '',
    props: Object.entries(props).map(([name, value]) => {
      const action = name.startsWith('on') && typeof value === 'number';
      return { name,
        kind: action ? 'action' : typeof value,
        stringValue: typeof value === 'string' ? value : '',
        numberValue: typeof value === 'number' ? value : 0,
        booleanValue: typeof value === 'boolean' ? value : false,
        actionSlot: action ? value : -1, actionBindings: {} };
    }), children };
}

function textValues(nodes) {
  return nodes.filter(entry => entry.type === 'Text').map(entry => entry.value);
}

function one(nodes, type) {
  const found = nodes.filter(entry => entry.type === type);
  assert.equal(found.length, 1, `expected one ${type}`);
  return found[0];
}

test('TextField paints the pack-v2 value, label, keyboard and accessibility contract', () => {
  const { nodes, events, component } = paintTree(node('TextField', {
    label: 'Name', value: 'Ada', keyboardType: 'email', accessibilityLabel: 'Full name', onChange: 21
  }));
  const input = one(nodes, 'TextInput');
  assert.equal(input.value.text, 'Ada');
  assert.equal(input.value.placeholder, 'Name');
  assert.equal(input.attrs.type, 'normal');
  assert.equal(input.attrs.accessibilityText, 'Full name');
  assert.equal(input.attrs.enabled, undefined, 'TextField declares no enabled prop');
  input.attrs.onChange('Grace');
  assert.deepEqual(events, [[21, 7, 'Grace']]);
  input.attrs.onChange('Grace');
  assert.deepEqual(events, [[21, 7, 'Grace']], 'a native echo is not another typed change');
  input.attrs.onChange('');
  assert.deepEqual(events, [[21, 7, 'Grace'], [21, 7, '']]);
  assert.equal(component.textFieldShown(), '');

  const defaults = paintTree(node('TextField', { label: 'Plain', value: 'text' }));
  const plain = one(defaults.nodes, 'TextInput');
  assert.equal(plain.attrs.type, 'normal');
  assert.equal(plain.attrs.accessibilityText, '');
  assert.ok(!textValues(defaults.nodes).some(value => value.length > 0 && value !== 'Plain'));

  for (const keyboardType of ['number', 'numeric', 'decimal', 'email', 'phone', 'uri', 'url', 'password', 'text', '']) {
    const hinted = paintTree(node('TextField', {
      label: 'Value', value: 'base', keyboardType: keyboardType, onChange: 21
    }));
    const control = one(hinted.nodes, 'TextInput');
    assert.equal(control.attrs.type, 'normal', keyboardType);
    control.attrs.onChange('12ab@c.d /-');
    assert.deepEqual(hinted.events, [[21, 7, '12ab@c.d /-']], keyboardType);
  }
});

test('TextField style multiline uses TextArea with the same draft and payload', () => {
  const { nodes, events } = paintTree(node('TextField', {
    label: 'Note', value: 'kept', style: 'multiline', onChange: 21
  }));
  const area = one(nodes, 'TextArea');
  assert.equal(area.value.text, 'kept');
  assert.equal(area.value.placeholder, 'Note');
  area.attrs.onChange('two\nlines');
  assert.deepEqual(events, [[21, 7, 'two\nlines']]);
});

test('TextField keeps a rejected draft and replaces it when the authoritative value changes', () => {
  const first = node('TextField', { label: 'Name', value: 'Ada', onChange: 21 });
  const painter = persistentTree(first);
  let input = one(painter.nodes, 'TextInput');
  assert.equal(input.value.text, 'Ada');
  input.attrs.onChange('typed');
  assert.deepEqual(painter.events, [[21, 7, 'typed']]);
  painter.render();
  assert.equal(one(painter.nodes, 'TextInput').value.text, 'typed');
  // The parent rejected the edit: the authoritative value did not move.
  painter.update(node('TextField', { label: 'Name', value: 'Ada', onChange: 21 }));
  assert.equal(one(painter.nodes, 'TextInput').value.text, 'typed');
  // A moved authoritative value starts a fresh draft.
  painter.update(node('TextField', { label: 'Name', value: 'Grace', onChange: 21 }));
  input = one(painter.nodes, 'TextInput');
  assert.equal(input.value.text, 'Grace');
  input.attrs.onChange('Grace!');
  assert.deepEqual(painter.events, [[21, 7, 'typed'], [21, 7, 'Grace!']]);
});

test('TextField invalid state is independent of the optional message and never suppresses input', () => {
  const required = paintTree(node('TextField', {
    label: 'Name', value: '', required: true, requiredMessage: 'Needed', onChange: 21
  }));
  assert.ok(textValues(required.nodes).includes('Needed'));
  assert.equal(one(required.nodes, 'TextInput').attrs.border.color, '#CC0000');
  required.nodes.find(entry => entry.type === 'TextInput').attrs.onChange('Ada');
  assert.deepEqual(required.events, [[21, 7, 'Ada']]);

  const requiredEmpty = paintTree(node('TextField', {
    label: 'Name', value: '', required: true, onChange: 21
  }));
  assert.equal(one(requiredEmpty.nodes, 'TextInput').attrs.border.color, '#CC0000');
  assert.deepEqual(textValues(requiredEmpty.nodes), ['Name']);

  const email = paintTree(node('TextField', {
    label: 'Email', value: 'a@b', email: true, emailMessage: 'Bad email', onChange: 21
  }));
  assert.ok(textValues(email.nodes).includes('Bad email'));
  assert.equal(one(email.nodes, 'TextInput').attrs.border.color, '#CC0000');

  const emailEmpty = paintTree(node('TextField', {
    label: 'Email', value: 'a@b', email: true, onChange: 21
  }));
  assert.equal(one(emailEmpty.nodes, 'TextInput').attrs.border.color, '#CC0000');
  assert.deepEqual(textValues(emailEmpty.nodes), ['Email']);

  const short = paintTree(node('TextField', {
    label: 'Code', value: 'ab', minLength: 3, minLengthMessage: 'Longer', onChange: 21
  }));
  assert.ok(textValues(short.nodes).includes('Longer'));
  assert.equal(one(short.nodes, 'TextInput').attrs.border.color, '#CC0000');

  const long = paintTree(node('TextField', {
    label: 'Code', value: 'abcd', maxLength: 3, maxLengthMessage: 'Shorter', onChange: 21
  }));
  assert.ok(textValues(long.nodes).includes('Shorter'));
  assert.equal(one(long.nodes, 'TextInput').attrs.border.color, '#CC0000');

  const valid = paintTree(node('TextField', { label: 'Name', value: 'Ada', required: true, onChange: 21 }));
  assert.equal(one(valid.nodes, 'TextInput').attrs.border.color, 'sys.color.comp_divider');
  assert.deepEqual(textValues(valid.nodes), ['Name']);
});

test('TextField pattern feedback is deferred and never gates input', () => {
  const deferred = paintTree(node('TextField', {
    label: 'Digits', value: '12ab', pattern: '[0-9]+', patternMessage: 'Digits only', onChange: 21
  }));
  assert.ok(!textValues(deferred.nodes).includes('Digits only'));
  deferred.nodes.find(entry => entry.type === 'TextInput').attrs.onChange('12');
  assert.deepEqual(deferred.events, [[21, 7, '12']]);
});

test('TextField helpers keep the declared non-pattern rules, whitespace and UTF-16 lengths', () => {
  const { textFieldEmail, textFieldRule } = environment([], []);
  assert.equal(textFieldEmail('a@b.co'), true);
  assert.equal(textFieldEmail('a@b'), false);
  assert.equal(textFieldEmail('a@b.co\u00A0'), false);
  assert.equal(textFieldEmail('a@b.co\u001C'), false);
  assert.equal(textFieldEmail('a@b.co\u001D'), false);
  assert.equal(textFieldEmail('a@b.co\u001E'), false);
  assert.equal(textFieldEmail('a@b.co\u001F'), false);
  assert.equal(textFieldEmail('a@b.co\u0085'), true);
  assert.equal(textFieldEmail('a@b.co\uFEFF'), true);
  assert.equal(textFieldRule('', true, false, 0, 0), 'required');
  assert.equal(textFieldRule('', false, true, 3, 0), '');
  assert.equal(textFieldRule('ab', false, true, 0, 0), 'email');
  assert.equal(textFieldRule('\uD83D\uDE00', false, false, 3, 0), 'minLength');
  assert.equal(textFieldRule('\uD83D\uDE00', false, false, 0, 2), '');
  assert.equal(textFieldRule('\uD83D\uDE00\uD83D\uDE00', false, false, 0, 3), 'maxLength');
});

test('Toggle and Checkbox paint checked state, accessible labels, targets and one boolean payload', () => {
  const toggle = paintTree(node('Toggle', {
    label: 'Enabled', checked: true, style: 'accent', accessibilityLabel: 'Enable feature', onChange: 22
  }));
  const toggleNode = one(toggle.nodes, 'Toggle');
  assert.equal(toggleNode.value.type, 'switch');
  assert.equal(toggleNode.value.isOn, true);
  assert.equal(toggleNode.attrs.accessibilityText, 'Enable feature');
  assert.equal(toggleNode.attrs.constraintSize.minWidth, 48);
  assert.equal(toggleNode.attrs.constraintSize.minHeight, 48);
  assert.equal(toggleNode.attrs.enabled, undefined);
  assert.equal(toggleNode.attrs.onClick, undefined);
  assert.ok(textValues(toggle.nodes).includes('Enabled'));
  toggleNode.attrs.onChange(false);
  assert.deepEqual(toggle.events, [[22, 7, false]]);
  assert.equal(toggle.events.length, 1, 'one callback per interaction');

  const toggleFallback = paintTree(node('Toggle', { label: 'Notifications', checked: false, onChange: 22 }));
  assert.equal(one(toggleFallback.nodes, 'Toggle').attrs.accessibilityText, 'Notifications');

  const checkbox = paintTree(node('Checkbox', {
    label: 'Remember', checked: false, accessibilityLabel: 'Remember me', onChange: 23
  }));
  const checkboxNode = one(checkbox.nodes, 'Checkbox');
  assert.equal(checkboxNode.attrs.select, false);
  assert.equal(checkboxNode.attrs.accessibilityText, 'Remember me');
  assert.equal(checkboxNode.attrs.constraintSize.minWidth, 48);
  assert.equal(checkboxNode.attrs.constraintSize.minHeight, 48);
  assert.equal(checkboxNode.attrs.enabled, undefined);
  assert.equal(checkboxNode.attrs.onClick, undefined);
  assert.ok(textValues(checkbox.nodes).includes('Remember'));
  checkboxNode.attrs.onChange(true);
  assert.deepEqual(checkbox.events, [[23, 7, true]]);
  assert.equal(checkbox.events.length, 1, 'one callback per interaction');

  const checkboxFallback = paintTree(node('Checkbox', { label: 'Remember me', checked: false }));
  assert.equal(one(checkboxFallback.nodes, 'Checkbox').attrs.accessibilityText, 'Remember me');

  const actionless = paintTree(node('Checkbox', { label: 'No callback', checked: false }));
  one(actionless.nodes, 'Checkbox').attrs.onChange(true);
  assert.deepEqual(actionless.events, []);
});

test('migrated form controls ignore legacy enabled/value/text aliases', () => {
  const field = paintTree(node('TextField', {
    label: 'Name', value: 'Ada', enabled: false, supporting: 'legacy', error: 'legacy error', onChange: 21
  }));
  const input = one(field.nodes, 'TextInput');
  assert.equal(input.attrs.enabled, undefined);
  input.attrs.onChange('Grace');
  assert.deepEqual(field.events, [[21, 7, 'Grace']]);
  assert.ok(!textValues(field.nodes).includes('legacy'));
  assert.ok(!textValues(field.nodes).includes('legacy error'));

  const toggle = paintTree(node('Toggle', {
    label: 'Flag', text: 'legacy label', value: 'legacy value', checked: false, enabled: false, onChange: 22
  }));
  const toggleNode = one(toggle.nodes, 'Toggle');
  assert.equal(toggleNode.attrs.enabled, undefined);
  assert.ok(!textValues(toggle.nodes).includes('legacy label'));
  toggleNode.attrs.onChange(true);
  assert.deepEqual(toggle.events, [[22, 7, true]]);
});

test('rendererEventPayload converts the declared boolean and string payloads at the native boundary', () => {
  assert.equal(rendererEventPayload('typed text'), 'typed text');
  assert.equal(rendererEventPayload(true), 'true');
  assert.equal(rendererEventPayload(false), 'false');
  assert.equal(rendererEventPayload(0), '0');
  assert.equal(rendererEventPayload(null), null);
});

test('host-only: the direct fixture passes shared renderer admission and reflects accepted values', () => {
  const context = vm.createContext({});
  vm.runInContext(read(path.join(raw, 'protocol.js')), context);
  const api = context.ArkProtocol;
  const projections = new Map(api.RENDERER_PROJECTIONS.map(name => [name, read(path.join(raw, name))]));
  vm.runInContext(api.rendererContractScript('screen', projections), context);
  for (const name of api.RENDERER_BINDINGS) vm.runInContext(read(path.join(raw, name)), context);

  const fixtureRecorder = recordFixture();
  const first = fixtureRecorder.panel('Ada', false, true, 'Name: Ada');
  assert.equal(context.validateRendererValues(first), true);
  assert.equal(context.validateRendererValues(fixtureRecorder.panel('', false, true, 'Name: ')), true);
  assert.equal(context.validateRendererValues(fixtureRecorder.panel('Grace', false, true, 'Name: Grace')), true);
  assert.equal(context.validateRendererValues(fixtureRecorder.panel('Grace', true, false, 'Enabled: true')), true);
  assert.equal(context.validateRendererValues(node('TextField', {
    label: 'Note', value: 'a', style: 'multiline'
  })), true);

  assert.ok(fixtureRecorder.nodes.some(entry => entry.type === 'TextInput' && entry.value.text === 'Ada'));
  assert.equal(one(fixtureRecorder.nodes, 'TextInput').attrs.border.color, 'sys.color.comp_divider');
  const fixtureToggle = one(fixtureRecorder.nodes, 'Toggle');
  assert.equal(fixtureToggle.value.isOn, false);
  assert.equal(fixtureToggle.attrs.accessibilityText, 'Enabled');
  assert.equal(fixtureToggle.attrs.constraintSize.minWidth, 48);
  assert.equal(fixtureToggle.attrs.constraintSize.minHeight, 48);
  const fixtureCheckbox = one(fixtureRecorder.nodes, 'Checkbox');
  assert.equal(fixtureCheckbox.attrs.select, true);
  assert.equal(fixtureCheckbox.attrs.accessibilityText, 'Remember');
  assert.equal(fixtureCheckbox.attrs.constraintSize.minWidth, 48);
  assert.equal(fixtureCheckbox.attrs.constraintSize.minHeight, 48);

  const empty = paintTree(fixtureRecorder.panel('', false, true, 'Name: '));
  assert.equal(one(empty.nodes, 'TextInput').attrs.border.color, '#CC0000');
  assert.deepEqual(textValues(empty.nodes), ['Form controls', 'Name', 'Enabled', 'Remember', 'Name: ']);

  one(fixtureRecorder.nodes, 'TextInput').attrs.onChange('Grace');
  fixtureRecorder.rebuild();
  assert.ok(fixtureRecorder.nodes.some(entry => entry.type === 'TextInput' && entry.value.text === 'Grace'));
  assert.ok(textValues(fixtureRecorder.nodes).includes('Name: Grace'));

  one(fixtureRecorder.nodes, 'Toggle').attrs.onChange(true);
  fixtureRecorder.rebuild();
  assert.equal(one(fixtureRecorder.nodes, 'Toggle').value.isOn, true);
  assert.ok(textValues(fixtureRecorder.nodes).includes('Enabled: true'));

  one(fixtureRecorder.nodes, 'Checkbox').attrs.onChange(false);
  fixtureRecorder.rebuild();
  assert.equal(one(fixtureRecorder.nodes, 'Checkbox').attrs.select, false);
  assert.ok(textValues(fixtureRecorder.nodes).includes('Remember: false'));
  assert.deepEqual(fixtureRecorder.events, [[21, 1, 'Grace'], [22, 2, true], [23, 3, false]]);
});
