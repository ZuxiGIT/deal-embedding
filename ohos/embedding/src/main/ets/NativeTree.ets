import { Tree, prop } from './Protocol';

function identity(tree: Tree): string {
  if (tree.keyKind === 'none') return tree.structural;
  if (tree.keyKind === 'number') return tree.structural + '\u0000number\u0000' + tree.keyNumber.toString();
  return tree.structural + '\u0000string\u0000' + tree.keyString;
}

function currencySymbol(currency: string): string {
  if (currency === 'EUR') return '€';
  if (currency === 'USD') return '$';
  if (currency === 'GBP') return '£';
  if (currency === 'JPY') return '¥';
  return currency + ' ';
}

@Component
export struct NativeTree {
  @Prop tree: Tree;
  @Prop version: number = 0;
  dispatch: (slot: number, version: number, payload: string | number | boolean | null) => void = () => {};

  private value(): string {
    const value = prop(this.tree, 'value');
    return value ? value.numberValue.toString() : '';
  }

  private label(name: string): string {
    const value = prop(this.tree, name);
    return value ? value.stringValue : '';
  }

  private intValue(name: string): number {
    const value = prop(this.tree, name);
    return value ? value.numberValue : 0;
  }

  private boolValue(name: string): boolean {
    const value = prop(this.tree, name);
    return value ? value.booleanValue : false;
  }

  private buttonEnabled(): boolean {
    const value = prop(this.tree, 'enabled');
    return value ? value.booleanValue : true;
  }

  private money(): string {
    const units = this.intValue('minorUnits');
    const symbol = currencySymbol(this.label('currency'));
    const negative = units < 0;
    const absolute = Math.abs(units);
    const major = Math.floor(absolute / 100);
    const minor = absolute % 100;
    const minorText = minor < 10 ? '0' + minor.toString() : minor.toString();
    return (negative ? '-' : '') + symbol + major.toString() + '.' + minorText;
  }

  private noticeColor(tone: string): string {
    if (tone === 'success') return '#1E7A46';
    if (tone === 'warning') return '#B45309';
    return '#5B5B5B';
  }

  private selectOptions(): SelectOption[] {
    const raw = this.label('options');
    const parts = raw.split('|');
    const out: SelectOption[] = [];
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed !== '') out.push({ value: trimmed });
    }
    return out;
  }

  private selectIndex(): number {
    const current = this.label('value');
    const parts = this.label('options').split('|');
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].trim() === current) return i;
    }
    return 0;
  }

  private fire(name: string, payload: string | number | boolean | null = null): void {
    const action = prop(this.tree, name);
    if (action) this.dispatch(action.actionSlot, this.version, payload);
  }

  build() {
    if (this.tree.component === 'ui.Column') {
      Column({ space: 8 }) {
        ForEach(this.tree.children, (child: Tree) => {
          NativeTree({ tree: child, version: this.version, dispatch: this.dispatch })
        }, (child: Tree) => identity(child))
      }.width('100%').alignItems(HorizontalAlign.Center)
    } else if (this.tree.component === 'ui.Row') {
      Flex({ wrap: FlexWrap.Wrap, justifyContent: FlexAlign.Center, alignItems: ItemAlign.Center }) {
        ForEach(this.tree.children, (child: Tree) => {
          NativeTree({ tree: child, version: this.version, dispatch: this.dispatch }).margin({ right: 8, bottom: 4 })
        }, (child: Tree) => identity(child))
      }.width('100%')
    } else if (this.tree.component === 'ui.Card' || this.tree.component === 'ui.Section' ||
               this.tree.component === 'ui.KeyedList') {
      Column({ space: 8 }) {
        if (this.label('title') !== '') Text(this.label('title')).fontSize(18).fontWeight(FontWeight.Medium)
        if (this.label('summary') !== '') Text(this.label('summary')).fontSize(14).fontColor('#666666')
        ForEach(this.tree.children, (child: Tree) => {
          NativeTree({ tree: child, version: this.version, dispatch: this.dispatch })
        }, (child: Tree) => identity(child))
      }.width('100%').alignItems(HorizontalAlign.Center)
    } else if (this.tree.component === 'ui.IntText' || this.tree.component === 'ui.Time') {
      Text(this.value()).fontSize(24)
    } else if (this.tree.component === 'ui.Text' || this.tree.component === 'ui.Hero' ||
               this.tree.component === 'ui.Heading' || this.tree.component === 'ui.Caption') {
      Text(this.label('value')).fontSize(16)
    } else if (this.tree.component === 'ui.Button' || this.tree.component === 'ui.PrimaryAction' ||
               this.tree.component === 'ui.SecondaryAction') {
      if (this.label('accessibilityLabel') === 'auto-run') {
        Blank()
      } else {
        Button(this.label('text'))
          .enabled(this.buttonEnabled())
          .accessibilityText(this.label('accessibilityLabel'))
          .onClick(() => this.fire('onClick'))
      }
    } else if (this.tree.component === 'ui.Option') {
      Column({ space: 4 }) {
        Text((this.boolValue('selected') ? '✓ ' : '') + this.label('title'))
          .fontSize(16)
          .fontWeight(this.boolValue('selected') ? FontWeight.Medium : FontWeight.Normal)
        if (this.label('detail') !== '') Text(this.label('detail')).fontSize(13).fontColor('#666666')
        if (this.label('price') !== '') Text(this.label('price')).fontSize(14)
      }
      .width('100%')
      .padding(8)
      .borderRadius(8)
      .borderWidth(1)
      .borderColor(this.boolValue('selected') ? '#2E7D32' : '#E0E0E0')
      .backgroundColor(this.boolValue('selected') ? '#EAF5EC' : '#00000000')
      .onClick(() => this.fire('onSelect', this.label('value')))
    } else if (this.tree.component === 'ui.Item') {
      Column({ space: 4 }) {
        Text(this.label('title')).fontSize(16)
        if (this.label('detail') !== '') Text(this.label('detail')).fontSize(13).fontColor('#666666')
        if (this.label('meta') !== '') Text(this.label('meta')).fontSize(12).fontColor('#888888')
        if (this.label('trailing') !== '') Text(this.label('trailing')).fontSize(14)
      }.width('100%').padding(8)
    } else if (this.tree.component === 'ui.Toggle') {
      Row({ space: 8 }) {
        Toggle({ type: ToggleType.Switch, isOn: this.boolValue('checked') })
          .onChange(() => this.fire('onChange', this.label('value')))
        if (this.label('text') !== '') Text(this.label('text')).fontSize(14)
      }.width('100%')
    } else if (this.tree.component === 'ui.IntField') {
      Column({ space: 4 }) {
        if (this.label('label') !== '') Text(this.label('label')).fontSize(13).fontColor('#666666')
        TextInput({ text: this.value(), placeholder: this.label('label') })
          .type(InputType.Number)
          .enabled(this.buttonEnabled())
          .onChange((value: string) => {
            if (value !== '' && Number.parseInt(value, 10) !== this.intValue('value')) {
              this.fire('onChange', Number.parseInt(value, 10));
            }
          })
        if (this.label('supporting') !== '') Text(this.label('supporting')).fontSize(12).fontColor('#888888')
        if (this.label('error') !== '') Text(this.label('error')).fontSize(12).fontColor('#CC0000')
      }.width('100%')
    } else if (this.tree.component === 'ui.TextField' || this.tree.component === 'ui.SearchField') {
      Column({ space: 4 }) {
        if (this.label('label') !== '') Text(this.label('label')).fontSize(13).fontColor('#666666')
        TextInput({ text: this.label('value'), placeholder: this.label('label') })
          .enabled(this.buttonEnabled())
          .onChange((value: string) => {
            if (value !== this.label('value')) this.fire('onChange', value);
          })
        if (this.label('supporting') !== '') Text(this.label('supporting')).fontSize(12).fontColor('#888888')
        if (this.label('error') !== '') Text(this.label('error')).fontSize(12).fontColor('#CC0000')
      }.width('100%')
    } else if (this.tree.component === 'ui.Choice' || this.tree.component === 'ui.Filters') {
      Column({ space: 4 }) {
        if (this.label('label') !== '') Text(this.label('label')).fontSize(13).fontColor('#666666')
        Row({ space: 8 }) {
          Button(this.label('first')).onClick(() => this.fire('onFirst', this.label('first')))
          Button(this.label('second')).onClick(() => this.fire('onSecond', this.label('second')))
          Button(this.label('third')).onClick(() => this.fire('onThird', this.label('third')))
        }.width('100%')
      }.width('100%')
    } else if (this.tree.component === 'ui.Select') {
      Column({ space: 4 }) {
        if (this.label('label') !== '') Text(this.label('label')).fontSize(13).fontColor('#666666')
        Select(this.selectOptions())
          .selected(this.selectIndex())
          .value(this.label('value'))
          .enabled(this.buttonEnabled())
          .onSelect((_index: number, value: string) => this.fire('onChange', value))
      }.width('100%')
    } else if (this.tree.component === 'ui.Progress') {
      Text(this.label('label') !== '' ? this.label('label') : 'Loading…').fontSize(14)
    } else if (this.tree.component === 'ui.Failure') {
      Column({ space: 8 }) {
        Text(this.label('text')).fontSize(14).fontColor('#CC0000')
        Button('Retry').onClick(() => this.fire('onRetry'))
      }
    } else if (this.tree.component === 'ui.Notice') {
      Text(this.label('text')).fontSize(14).fontWeight(FontWeight.Medium).fontColor(this.noticeColor(this.label('tone')))
    } else if (this.tree.component === 'ui.Spinner') {
      LoadingProgress().width(24).height(24)
    } else if (this.tree.component === 'ui.Money') {
      Text(this.label('label') + ' ' + this.money()).fontSize(14)
    } else if (this.tree.component === 'ui.Metric') {
      Text(this.label('label') + ' ' + this.label('value') + (this.label('unit') !== '' ? ' ' + this.label('unit') : '')).fontSize(14)
    } else if (this.tree.component === 'ui.Comparison') {
      Column({ space: 4 }) {
        if (this.label('status') !== '') Text(this.label('status')).fontSize(14).fontWeight(FontWeight.Medium)
        ForEach(this.tree.children, (child: Tree) => {
          NativeTree({ tree: child, version: this.version, dispatch: this.dispatch })
        }, (child: Tree) => identity(child))
      }.width('100%')
    } else {
      Text(this.tree.component).fontSize(12)
    }
  }
}
