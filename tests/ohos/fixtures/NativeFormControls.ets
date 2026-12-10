// A normal pack-v2 form supplied directly to NativeTree. The host test also
// hands each panel to the packaged renderer admission validator; no live
// Session, production transport or production renderer path is exercised.
// TextField pattern feedback is deferred until a bounded OHOS mechanism is wired;
// NativeTree does not evaluate an app-authored pattern. Keyboard hints also defer
// parity: the painter uses Normal input so literal text is never filtered.
import { NativeTree, Tree, rendererEventPayload } from 'embedding';

function panel(name: string, toggleOn: boolean, remember: boolean, status: string): Tree {
  return {
    component: 'ui.Column', structural: 'form', keyKind: 'string', keyNumber: 0, keyString: 'form',
    props: [
      { name: 'style', kind: 'string', stringValue: 'surface', numberValue: 0, booleanValue: false,
        actionSlot: -1, actionBindings: {} }
    ],
    children: [
      {
        component: 'ui.Text', structural: 'heading', keyKind: 'string', keyNumber: 0, keyString: 'heading',
        props: [
          { name: 'text', kind: 'string', stringValue: 'Form controls', numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'style', kind: 'string', stringValue: 'heading', numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} }
        ],
        children: []
      },
      {
        component: 'ui.TextField', structural: 'name', keyKind: 'string', keyNumber: 0, keyString: 'name',
        props: [
          { name: 'label', kind: 'string', stringValue: 'Name', numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'value', kind: 'string', stringValue: name, numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'keyboardType', kind: 'string', stringValue: 'text', numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'required', kind: 'boolean', stringValue: '', numberValue: 0, booleanValue: true,
            actionSlot: -1, actionBindings: {} },
          { name: 'onChange', kind: 'action', stringValue: '', numberValue: 0, booleanValue: false,
            actionSlot: 21, actionBindings: {} }
        ],
        children: []
      },
      {
        component: 'ui.Toggle', structural: 'enabled', keyKind: 'string', keyNumber: 0, keyString: 'enabled',
        props: [
          { name: 'label', kind: 'string', stringValue: 'Enabled', numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'checked', kind: 'boolean', stringValue: '', numberValue: 0, booleanValue: toggleOn,
            actionSlot: -1, actionBindings: {} },
          { name: 'onChange', kind: 'action', stringValue: '', numberValue: 0, booleanValue: false,
            actionSlot: 22, actionBindings: {} }
        ],
        children: []
      },
      {
        component: 'ui.Checkbox', structural: 'remember', keyKind: 'string', keyNumber: 0, keyString: 'remember',
        props: [
          { name: 'label', kind: 'string', stringValue: 'Remember', numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'checked', kind: 'boolean', stringValue: '', numberValue: 0, booleanValue: remember,
            actionSlot: -1, actionBindings: {} },
          { name: 'onChange', kind: 'action', stringValue: '', numberValue: 0, booleanValue: false,
            actionSlot: 23, actionBindings: {} }
        ],
        children: []
      },
      {
        component: 'ui.Text', structural: 'status', keyKind: 'string', keyNumber: 0, keyString: 'status',
        props: [
          { name: 'text', kind: 'string', stringValue: status, numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} },
          { name: 'style', kind: 'string', stringValue: 'muted', numberValue: 0, booleanValue: false,
            actionSlot: -1, actionBindings: {} }
        ],
        children: []
      }
    ]
  };
}

@Entry
@Component
struct NativeFormControls {
  @State private name: string = 'Ada';
  @State private toggleOn: boolean = false;
  @State private remember: boolean = true;
  @State private status: string = 'Name: Ada';
  @State private version: number = 1;

  private receive(slot: number, version: number, payload: string | null): void {
    if (version !== this.version) return;
    if (slot === 21 && typeof payload === 'string') {
      this.name = payload;
      this.status = 'Name: ' + payload;
    } else if (slot === 22 && (payload === 'true' || payload === 'false')) {
      this.toggleOn = payload === 'true';
      this.status = 'Enabled: ' + payload;
    } else if (slot === 23 && (payload === 'true' || payload === 'false')) {
      this.remember = payload === 'true';
      this.status = 'Remember: ' + payload;
    } else {
      return;
    }
    this.version += 1;
  }

  build() {
    Column() {
      NativeTree({ tree: panel(this.name, this.toggleOn, this.remember, this.status), version: this.version,
        dispatch: (slot: number, version: number, payload: string | number | boolean | null): void => {
          this.receive(slot, version, rendererEventPayload(payload));
        }
      })
    }.padding(16).width('100%')
  }
}
