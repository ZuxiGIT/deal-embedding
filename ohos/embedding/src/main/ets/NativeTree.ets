import { Tree, prop } from './Protocol';

function identity(tree: Tree): string {
  if (tree.keyKind === 'none') return tree.structural;
  if (tree.keyKind === 'number') return tree.structural + '\u0000number\u0000' + tree.keyNumber.toString();
  return tree.structural + '\u0000string\u0000' + tree.keyString;
}

// Pack-v2 field values use plain decimal text, including when Number.toString()
// would choose exponential notation. Never round the authoritative field value.
function numberFieldText(value: number): string {
  const spelling: string = value.toString();
  const e: number = spelling.indexOf('e');
  if (e < 0) return spelling;
  const negative: boolean = spelling.startsWith('-');
  const mantissa: string = spelling.substring(negative ? 1 : 0, e);
  const exponent: number = Number(spelling.substring(e + 1));
  const point: number = mantissa.indexOf('.');
  const digits: string = mantissa.replace('.', '');
  const position: number = (point < 0 ? mantissa.length : point) + exponent;
  let plain: string;
  if (position <= 0) plain = '0.' + '0'.repeat(-position) + digits;
  else if (position >= digits.length) plain = digits + '0'.repeat(position - digits.length);
  else plain = digits.substring(0, position) + '.' + digits.substring(position);
  return (negative ? '-' : '') + plain;
}

function numberFieldPayload(raw: string, minimum: number, maximum: number): number | null {
  // Match the entire decimal draft. In particular, JS `$` alone also accepts
  // the position before a final newline, which the pack grammar does not.
  if (!/^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)(?![\s\S])/.test(raw)) return null;
  const value: number = Number(raw);
  return Number.isFinite(value) && value >= minimum && value <= maximum ? value : null;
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
  @Prop @Watch('syncNumberDraft') tree: Tree;
  @Prop version: number = 0;
  // The caller chooses the paint contract for the whole tree; props are not a version signal.
  @Prop @Watch('syncNumberDraft') painterMode: 'legacy' | 'pack-v2' = 'legacy';
  @State private numberDraft: string = '';
  private numberOrigin: string = '';
  private numberIdentity: string = '';
  dispatch: (slot: number, version: number, payload: string | number | boolean | null) => void = () => {};

  private value(): string {
    const value = prop(this.tree, 'value');
    return value ? value.numberValue.toString() : '';
  }

  private label(name: string): string {
    const value = prop(this.tree, name);
    if (this.painterMode === 'pack-v2') return value?.kind === 'string' ? value.stringValue : '';
    return value ? value.stringValue : '';
  }

  private numberProp(name: string, fallback: number): number {
    const value = prop(this.tree, name);
    return value?.kind === 'number' ? value.numberValue : fallback;
  }

  private accessibilityLabel(fallback: string): string {
    const label: string = this.label('accessibilityLabel');
    return label === '' ? fallback : label;
  }

  private currentChild(prior: Tree): Tree {
    // ForEach keeps a child with the same key. Read its current props from the
    // reactive tree rather than holding on to the original item closure.
    const key: string = identity(prior);
    return this.tree.children.find((child: Tree): boolean => identity(child) === key) ?? prior;
  }

  private columnGap(): number {
    const style: string = this.label('style');
    if (style === 'compact') return 4;
    if (style === 'spacious') return 24;
    return 12;
  }

  private columnAlignment(): HorizontalAlign {
    const style: string = this.label('style');
    if (style === 'center') return HorizontalAlign.Center;
    if (style === 'end') return HorizontalAlign.End;
    return HorizontalAlign.Start;
  }

  private columnInset(): number {
    const style: string = this.label('style');
    return style === 'surface' || style === 'accent' ? 16 : 0;
  }

  private columnSurface(): ResourceColor {
    const style: string = this.label('style');
    if (style === 'surface') return $r('sys.color.background_secondary');
    if (style === 'accent') return $r('sys.color.comp_emphasize_tertiary');
    return Color.Transparent;
  }

  private textSize(): number {
    switch (this.label('style')) {
      case 'display': return 28;
      case 'metric': return 24;
      case 'caption': return 12;
      case 'eyebrow': return 14;
      default: return 16;
    }
  }

  private textWeight(): number {
    switch (this.label('style')) {
      case 'heading': return 600;
      case 'title':
      case 'eyebrow': return 500;
      default: return 400;
    }
  }

  private tone(style: string): ResourceColor {
    switch (style) {
      case 'accent': return $r('sys.color.font_emphasize');
      case 'success': return '#18734A';
      case 'warning': return $r('sys.color.warning');
      case 'danger': return $r('sys.color.alert');
      case 'muted': return $r('sys.color.font_secondary');
      default: return $r('sys.color.font_primary');
    }
  }

  private textTone(): ResourceColor {
    const style: string = this.label('style');
    // Text declares eyebrow, but does not declare the common accent style.
    return this.tone(style === 'eyebrow' ? 'accent' : style === 'accent' ? '' : style);
  }

  private buttonFill(): ResourceColor {
    switch (this.label('style')) {
      case 'secondary': return Color.Transparent;
      case 'success': return '#DFF5E8';
      case 'danger': return '#FDE6E5';
      default: return $r('sys.color.comp_background_emphasize');
    }
  }

  private buttonTone(): ResourceColor {
    switch (this.label('style')) {
      case 'secondary': return this.tone('accent');
      case 'success': return '#17633F';
      case 'danger': return '#9C2420';
      default: return $r('sys.color.font_on_primary');
    }
  }

  aboutToAppear(): void {
    this.syncNumberDraft();
  }

  private syncNumberDraft(): void {
    if (this.painterMode !== 'pack-v2' || this.tree.component !== 'ui.NumberField') {
      this.numberIdentity = '';
      this.numberOrigin = '';
      this.numberDraft = '';
      return;
    }
    const key: string = identity(this.tree);
    const text: string = numberFieldText(this.numberProp('value', 0));
    if (key !== this.numberIdentity || text !== this.numberOrigin) {
      this.numberIdentity = key;
      this.numberOrigin = text;
      this.numberDraft = text;
    }
  }

  private editNumber(raw: string): void {
    // A native echo of the controlled value is not a user event. Otherwise
    // retain the raw draft even when it cannot produce a committed number.
    if (raw === this.numberDraft) return;
    this.numberDraft = raw;
    const value: number | null = numberFieldPayload(raw, this.numberProp('minimum', 0), this.numberProp('maximum', 0));
    if (value !== null) this.fire('onChange', value);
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
    if (action && (this.painterMode !== 'pack-v2' || action.kind === 'action')) {
      this.dispatch(action.actionSlot, this.version, payload);
    }
  }

  build() {
    if (this.tree.component === 'ui.Column' && this.painterMode === 'pack-v2') {
      Column({ space: this.columnGap() }) {
        ForEach(this.tree.children, (child: Tree) => {
          NativeTree({ tree: this.currentChild(child), version: this.version, painterMode: this.painterMode,
            dispatch: this.dispatch })
        }, (child: Tree): string => identity(child))
      }
      .width('100%')
      .alignItems(this.columnAlignment())
      .padding(this.columnInset())
      .borderRadius(20)
      .backgroundColor(this.columnSurface())
    } else if (this.tree.component === 'ui.Column') {
      Column({ space: 8 }) {
        ForEach(this.tree.children, (child: Tree) => {
          NativeTree({ tree: child, version: this.version, painterMode: this.painterMode, dispatch: this.dispatch })
        }, (child: Tree): string => identity(child))
      }.width('100%').alignItems(HorizontalAlign.Center)
    } else if (this.tree.component === 'ui.Row') {
      Flex({ wrap: FlexWrap.Wrap, justifyContent: FlexAlign.Center, alignItems: ItemAlign.Center }) {
        ForEach(this.tree.children, (child: Tree) => {
          NativeTree({ tree: this.painterMode === 'pack-v2' ? this.currentChild(child) : child, version: this.version,
            painterMode: this.painterMode, dispatch: this.dispatch }).margin({ right: 8, bottom: 4 })
        }, (child: Tree) => identity(child))
      }.width('100%')
    } else if (this.tree.component === 'ui.Card' || this.tree.component === 'ui.Section' ||
               this.tree.component === 'ui.KeyedList') {
      Column({ space: 8 }) {
        if (this.label('title') !== '') Text(this.label('title')).fontSize(18).fontWeight(FontWeight.Medium)
        if (this.label('summary') !== '') Text(this.label('summary')).fontSize(14).fontColor('#666666')
        ForEach(this.tree.children, (child: Tree) => {
          NativeTree({ tree: this.painterMode === 'pack-v2' ? this.currentChild(child) : child, version: this.version,
            painterMode: this.painterMode, dispatch: this.dispatch })
        }, (child: Tree) => identity(child))
      }.width('100%').alignItems(HorizontalAlign.Center)
    } else if (this.tree.component === 'ui.IntText' || this.tree.component === 'ui.Time') {
      Text(this.value()).fontSize(24)
    } else if (this.tree.component === 'ui.Text' && this.painterMode === 'pack-v2') {
      Text(this.label('text'))
        .fontSize(this.textSize())
        .fontWeight(this.textWeight())
        .fontColor(this.textTone())
    } else if (this.tree.component === 'ui.Text' || this.tree.component === 'ui.Hero' ||
               this.tree.component === 'ui.Heading' || this.tree.component === 'ui.Caption') {
      Text(this.label('value')).fontSize(16)
    } else if (this.tree.component === 'ui.Button' && this.painterMode === 'pack-v2') {
      Button(this.label('text'))
        .constraintSize({ minWidth: 48, minHeight: 48 })
        .padding({ left: 16, right: 16, top: 12, bottom: 12 })
        .backgroundColor(this.buttonFill())
        .fontColor(this.buttonTone())
        .border({ width: this.label('style') === 'secondary' ? 1 : 0, color: this.buttonTone() })
        .enabled(this.buttonEnabled())
        .accessibilityText(this.accessibilityLabel(this.label('text')))
        .onClick((): void => {
          if (this.buttonEnabled()) this.fire('onClick', this.numberProp('value', 0));
        })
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
    } else if (this.tree.component === 'ui.NumberField' && this.painterMode === 'pack-v2') {
      Column({ space: 4 }) {
        Text(this.label('label')).fontSize(14).fontColor(this.tone(this.label('style')))
        Row({ space: 8 }) {
          // NUMBER_DECIMAL filters out the sign on this SDK. Normal input
          // preserves signed and temporarily invalid drafts; conversion, not
          // the keyboard, determines whether a number is delivered.
          TextInput({ text: this.numberDraft, placeholder: this.label('label') })
            .type(InputType.Normal)
            .layoutWeight(1)
            .constraintSize({ minHeight: 48 })
            .fontSize(16)
            .fontColor(this.tone(this.label('style')))
            .borderRadius(12)
            .border({ width: 1, color: $r('sys.color.comp_divider') })
            .accessibilityText(this.accessibilityLabel(this.label('label')))
            .onChange((raw: string): void => this.editNumber(raw))
          Text('±' + numberFieldText(this.numberProp('step', 1)))
            .fontSize(12)
            .fontColor(this.tone(this.label('style')))
        }.width('100%')
      }.width('100%').alignItems(HorizontalAlign.Start)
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
          NativeTree({ tree: this.painterMode === 'pack-v2' ? this.currentChild(child) : child, version: this.version,
            painterMode: this.painterMode, dispatch: this.dispatch })
        }, (child: Tree) => identity(child))
      }.width('100%')
    } else {
      Text(this.tree.component).fontSize(12)
    }
  }
}
