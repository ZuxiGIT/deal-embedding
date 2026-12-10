// A normal pack-v2 tree supplied directly to NativeTree. The production transport
// still uses older prop/event contracts; no live Session or production renderer
// admission path is exercised by this fixture.
import { NativeTree, Tree, rendererEventPayload } from 'embedding';

function panel(value: number, status: string): Tree {
  return {
    component: 'ui.Column', structural: 'measurements', keyKind: 'none', keyNumber: 0, keyString: '',
    props: [{ name: 'style', kind: 'string', stringValue: 'surface', numberValue: 0, booleanValue: false,
      actionSlot: -1, actionBindings: {} }],
    children: [
      {
        component: 'ui.Text', structural: 'heading', keyKind: 'none', keyNumber: 0, keyString: '', children: [],
        props: [
          { name: 'text', kind: 'string', stringValue: 'Temperature adjustment', numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'style', kind: 'string', stringValue: 'heading', numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} }
        ]
      },
      {
        component: 'ui.NumberField', structural: 'offset', keyKind: 'string', keyNumber: 0, keyString: 'probe', children: [],
        props: [
          { name: 'label', kind: 'string', stringValue: 'Offset (°C)', numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'value', kind: 'number', stringValue: '', numberValue: value, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'minimum', kind: 'number', stringValue: '', numberValue: -10, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'maximum', kind: 'number', stringValue: '', numberValue: 10, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'onChange', kind: 'action', stringValue: '', numberValue: 0, booleanValue: false,
            actionSlot: 11, actionBindings: {} }
        ]
      },
      {
        component: 'ui.Button', structural: 'preset', keyKind: 'none', keyNumber: 0, keyString: '', children: [],
        props: [
          { name: 'text', kind: 'string', stringValue: 'Use factory offset', numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'accessibilityLabel', kind: 'string', stringValue: 'Use factory offset of minus 3.75 degrees',
            numberValue: 0, booleanValue: false, actionSlot: -1, actionBindings: {} },
          { name: 'style', kind: 'string', stringValue: 'secondary', numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'value', kind: 'number', stringValue: '', numberValue: -3.75, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'onClick', kind: 'action', stringValue: '', numberValue: 0, booleanValue: false,
            actionSlot: 12, actionBindings: {} }
        ]
      },
      {
        component: 'ui.Text', structural: 'status', keyKind: 'none', keyNumber: 0, keyString: '', children: [],
        props: [
          { name: 'text', kind: 'string', stringValue: status, numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'style', kind: 'string', stringValue: 'muted', numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} }
        ]
      }
    ]
  };
}

@Entry
@Component
struct NativeControls {
  @State private tree: Tree = panel(1.25, 'Current offset: 1.25 °C');
  @State private version: number = 1;

  private receive(slot: number, version: number, payload: string | null): void {
    if (version !== this.version || typeof payload !== 'string' || (slot !== 11 && slot !== 12)) return;
    const value: number = Number(payload);
    if (!Number.isFinite(value)) return;
    this.tree = panel(value, 'Current offset: ' + payload + ' °C');
    this.version += 1;
  }

  build() {
    Column() {
      NativeTree({ tree: this.tree, version: this.version,
        dispatch: (slot: number, version: number, payload: string | number | boolean | null): void => {
          this.receive(slot, version, rendererEventPayload(payload));
        }
      })
    }.padding(16).width('100%')
  }
}
