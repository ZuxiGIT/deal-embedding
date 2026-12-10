export const ORIGIN = 'https://deal-arkweb.invalid';
export const BOOTSTRAP = ORIGIN + '/bootstrap.html';
// fixture.js is mount-specific checked code, never a packaged raw resource.
export const RESOURCE_NAMES: ReadonlyArray<string> = Object.freeze(['bootstrap.html', 'protocol.js', 'session.js', 'adapter.js']);
const SESSION_RESOURCES = [...RESOURCE_NAMES, 'fixture.js'];
// Host-only resource names. Never serve these through the experimental page's gate.
export const RENDERER_PROJECTIONS: ReadonlyArray<string> = Object.freeze([
  'prop-constraints.json', 'card-profile.json', 'prop-declarations.json'
]);
export const RENDERER_BINDINGS: ReadonlyArray<string> = Object.freeze(['text-pattern.js', 'renderer-admission.js']);

/**
 * Assemble the private Session issue from the exact packaged pack projections, as
 * Android RendererContractScript does. The host must supply its frozen target,
 * never an application or tree value. Load the returned script and the shared
 * RENDERER_BINDINGS before opening an isolate or evaluating compiled modules.
 * This only constructs renderer input; it does not admit a candidate or mount.
 */
export function rendererContractScript(target: string, projections: ReadonlyMap<string, string>): string {
  requireValue(target === 'screen' || target === 'chat' || target === 'card', 'ADMISSION_TARGET: invalid renderer target');
  const read = (name: string): Record<string, unknown> => {
    const text = projections.get(name);
    if (text === undefined) throw new Error('ADMISSION_PACK: issued renderer projection missing: ' + name);
    try {
      const value = record(JSON.parse(text));
      if (value.version !== 2) throw new Error('Pack version mismatch');
      return value;
    } catch (_) {
      throw new Error('ADMISSION_PACK: invalid renderer projection: ' + name);
    }
  };
  const contract = {
    target,
    constraints: read('prop-constraints.json'),
    card: read('card-profile.json'),
    declarations: read('prop-declarations.json')
  };
  // JSON data is quoted again as a JS string so __proto__ and other JSON keys
  // retain JSON semantics, rather than being interpreted as object-literal syntax.
  const literal = JSON.stringify(JSON.stringify(contract)).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `(() => { const issued = JSON.parse(${literal});
    const deep = value => { if (value !== null && typeof value === 'object') {
      Object.freeze(value); for (const name of Object.keys(value)) deep(value[name]); } };
    deep(issued);
    Object.defineProperty(globalThis, 'rendererContract', {value: issued, writable: false, configurable: false});
  })();`;
}
export const MAX_BYTES = 32768;
export const MAX_PENDING = 8;
export const MAX_RATE = 64;

export function parseLocalDateTime(text: string): number {
  if (typeof text !== 'string' || text.length > 40) throw new Error('Invalid date');
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:(T| )(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(text);
  if (match === null || match[0] !== text) throw new Error('Date must be local YYYY-MM-DD[THH:mm] or ISO-8601');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[5] === undefined ? 0 : Number(match[5]);
  const minute = match[6] === undefined ? 0 : Number(match[6]);
  const second = match[7] === undefined ? 0 : Number(match[7]);
  const millisecond = match[8] === undefined ? 0 : Number(match[8]);
  const zone = match[9];
  const wall = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond));
  if (year < 1970 || year > 9999 || wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month - 1 ||
    wall.getUTCDate() !== day || wall.getUTCHours() !== hour || wall.getUTCMinutes() !== minute ||
    wall.getUTCSeconds() !== second) throw new Error('Invalid date components');
  let result: number;
  if (zone === undefined) {
    const local = new Date(year, month - 1, day, hour, minute, second, millisecond);
    if (local.getFullYear() !== year || local.getMonth() !== month - 1 || local.getDate() !== day ||
      local.getHours() !== hour || local.getMinutes() !== minute || local.getSeconds() !== second ||
      local.getMilliseconds() !== millisecond) throw new Error('Invalid local date');
    result = local.getTime();
  } else {
    if (match[4] !== 'T') throw new Error('ISO date requires T');
    let offset = 0;
    if (zone !== 'Z') {
      const hours = Number(zone.slice(1, 3));
      const minutes = Number(zone.slice(4, 6));
      if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) throw new Error('Invalid date offset');
      offset = (hours * 60 + minutes) * 60000 * (zone[0] === '+' ? 1 : -1);
    }
    result = wall.getTime() - offset;
  }
  if (!Number.isFinite(result) || result < Date.UTC(1970, 0, 1) || result > Date.UTC(9999, 11, 31, 23, 59, 59, 999)) {
    throw new Error('Date outside supported range');
  }
  return result;
}

// Only the transport vocabulary is needed here. The issued target, numerical
// constraints, defaults and other semantic rules remain the responsibility of
// validateRendererValues in the checked Session (see rendererContractScript).
interface TransportProp { kind: string; required: boolean; }
interface TransportComponent { props: Map<string, TransportProp>; children: Set<string> | null; }
let snapshotDeclarations: ReadonlyMap<string, TransportComponent> | null = null;

/**
 * Install the canonical generated prop-declarations.json once, from trusted
 * library inputs, in both the host and page Protocol modules before receiving
 * any snapshots. This target-independent vocabulary contains no Session grants.
 * It is not read from an envelope or from compiled application code.
 */
export function installSnapshotDeclarations(projection: string): void {
  requireValue(snapshotDeclarations === null, 'Snapshot declarations already installed');
  const declarations = record(JSON.parse(projection));
  requireValue(declarations.version === 2 && Array.isArray(declarations.components), 'ADMISSION_PACK: snapshot declarations');
  const components = new Map<string, TransportComponent>();
  for (const value of declarations.components as unknown[]) {
    const component = record(value);
    requireValue(typeof component.component === 'string' && Array.isArray(component.props), 'ADMISSION_PACK: component declaration');
    // Keep ArkWeb's qualified component spelling; do not rewrite the tree to
    // Android's neutral renderer names or accept additional wire aliases.
    const name = 'ui.' + component.component;
    requireValue(!components.has(name), 'ADMISSION_PACK: duplicate component');
    const props = new Map<string, TransportProp>();
    for (const field of component.props as unknown[]) {
      const p = record(field);
      requireValue(typeof p.name === 'string' && !props.has(p.name) &&
        ['number', 'string', 'boolean', 'action', 'json', 'numbers'].includes(p.kind as string), 'ADMISSION_PACK: prop declaration');
      props.set(p.name as string, {
        kind: p.kind === 'numbers' ? 'json' : p.kind as string,
        required: p.optional !== true && !Object.prototype.hasOwnProperty.call(p, 'default')
      });
    }
    const children = component.children === undefined ? null : new Set<string>();
    if (children !== null) {
      requireValue(Array.isArray(component.children), 'ADMISSION_PACK: child declaration');
      for (const child of component.children as unknown[]) {
        requireValue(typeof child === 'string', 'ADMISSION_PACK: child component');
        children.add('ui.' + child);
      }
    }
    components.set(name, { props, children });
  }
  requireValue(components.size > 0, 'ADMISSION_PACK: empty declarations');
  snapshotDeclarations = components;
}
export interface Prop {
  name: string; kind: string; stringValue: string;
  numberValue: number; booleanValue: boolean; actionSlot: number; actionBindings: Record<string, unknown>;
}
export interface Tree {
  component: string; structural: string; keyKind: string; keyNumber: number;
  keyString: string; props: Prop[]; children: Tree[];
}
export interface Snapshot { tree: Tree; version: number; fault: string; }
export type Payload = string | number | boolean | null;
export interface Message {
  v: number; epoch: number; kind: string;
  id?: number; version?: number; serial?: number; slot?: number; payload?: Payload;
  snapshot?: Snapshot; module?: string; method?: string; args?: unknown[]; value?: unknown;
  ok?: boolean; error?: string; phase?: string; actionId?: number;
}
function requireValue(test: boolean, reason: string): void {
  if (!test) throw new Error(reason);
}
export function integer(value: unknown, minimum = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= 2147483647;
}
export function millisValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 253402300799999;
}
function record(value: unknown): Record<string, unknown> {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), 'Expected record');
  return value as Record<string, unknown>;
}
function exact(value: unknown, keys: string[]): Record<string, unknown> {
  const object = record(value);
  requireValue(Object.keys(object).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(object, key)), 'Closed record');
  return object;
}
function text(value: unknown, limit: number): boolean { return typeof value === 'string' && value.length <= limit; }
export function checkSnapshot(value: unknown): Snapshot {
  const snapshot = exact(value, ['tree', 'version', 'fault']);
  requireValue(integer(snapshot.version, 1) && text(snapshot.fault, 256), 'Invalid snapshot');
  if (snapshotDeclarations === null) throw new Error('ADMISSION_PACK: snapshot declarations not installed');
  const declarations = snapshotDeclarations;
  let count = 0;
  const identities = new Set<string>();
  function finiteJson(value: unknown): boolean {
    if (typeof value === 'number') return Number.isFinite(value);
    if (Array.isArray(value)) return value.every(finiteJson);
    if (value !== null && typeof value === 'object') return Object.values(value).every(finiteJson);
    return true;
  }
  function node(value: unknown, depth: number): void {
    requireValue(++count <= 32 && depth <= 8, 'Tree bound');
    const n = exact(value, ['component', 'structural', 'keyKind', 'keyNumber', 'keyString', 'props', 'children']);
    const declared = typeof n.component === 'string' ? declarations.get(n.component) : undefined;
    if (declared === undefined) throw new Error('Unknown renderer capability');
    requireValue(text(n.structural, 128), 'Invalid identity');
    requireValue(
      (n.keyKind === 'none' && n.keyNumber === 0 && n.keyString === '') ||
      (n.keyKind === 'number' && integer(n.keyNumber) && n.keyString === '') ||
      (n.keyKind === 'string' && n.keyNumber === 0 && text(n.keyString, 128) && (n.keyString as string) !== ''),
      'Unsupported key');
    const identity = (n.keyKind as string) === 'none'
      ? (n.structural as string)
      : (n.structural as string) + '\u0000' + (n.keyKind as string) + '\u0000' + ((n.keyKind as string) === 'number' ? String(n.keyNumber) : (n.keyString as string));
    requireValue(!identities.has(identity), 'Invalid identity');
    identities.add(identity);
    requireValue(Array.isArray(n.props) && n.props.length <= 16 && Array.isArray(n.children), 'Invalid collections');
    const seen = new Set<string>();
    for (const value of n.props as unknown[]) {
      const p = exact(value, ['name', 'kind', 'stringValue', 'numberValue', 'booleanValue', 'actionSlot', 'actionBindings']);
      requireValue(text(p.name, 32) && !seen.has(p.name as string) && text(p.stringValue, 256) &&
        typeof p.numberValue === 'number' && Number.isFinite(p.numberValue) && typeof p.booleanValue === 'boolean' && integer(p.actionSlot, -1), 'Invalid prop');
      // The Session retains captured bindings privately and publishes only slots.
      exact(p.actionBindings, []);
      seen.add(p.name as string);
      const field = declared.props.get(p.name as string);
      requireValue(field !== undefined && field.kind === p.kind, 'Prop contract');
      if (p.kind === 'action') {
        requireValue(integer(p.actionSlot), 'Invalid action');
      } else {
        requireValue(p.actionSlot === -1, 'Invalid inactive action slot');
      }
      if (p.kind === 'json') requireValue(finiteJson(JSON.parse(p.stringValue as string)), 'Invalid JSON prop');
    }
    for (const [name, field] of declared.props) {
      requireValue(!field.required || seen.has(name), 'Missing required prop: ' + name);
    }
    for (const child of n.children as unknown[]) {
      const c = record(child);
      requireValue(declared.children !== null && (declared.children.size === 0 || declared.children.has(c.component as string)), 'Child contract');
      node(child, depth + 1);
    }
  }
  // A snapshot has one declared root node, not necessarily a Column.
  node(snapshot.tree, 0);
  return value as Snapshot;
}
// Runtime capability registry. The host validates and dispatches capabilities
// against (module, method) contracts registered at runtime by the embedding and
// the app, instead of a hardcoded whitelist. `argKinds` drives transport
// validation; `handler` is the host-side implementation invoked after it.
export type CapabilityArgKind = 'string' | 'number' | 'millis';
export type CapabilityHandler = (args: unknown[]) => Promise<unknown>;
interface CapabilityContract { argKinds: CapabilityArgKind[]; handler: CapabilityHandler; }
const capabilityRegistry = new Map<string, Map<string, CapabilityContract>>();

export interface CapabilityEndpoint { module: string; methods: string[]; }

// The untrusted page receives names only; handlers and validation stay on the host.
export function capabilityEndpoints(): CapabilityEndpoint[] {
  const endpoints: CapabilityEndpoint[] = [];
  for (const [module, contracts] of capabilityRegistry) {
    endpoints.push({ module, methods: [...contracts.keys()] });
  }
  return endpoints;
}

export function registerCapability(module: string, method: string, argKinds: CapabilityArgKind[], handler: CapabilityHandler): void {
  requireValue(/^(host\/)?[a-z][a-z0-9-]{0,63}$/.test(module), 'Invalid capability module');
  requireValue(/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(method), 'Invalid capability method');
  requireValue(typeof handler === 'function' && argKinds.length <= 8 &&
    argKinds.every(kind => kind === 'string' || kind === 'number' || kind === 'millis'), 'Invalid capability signature');
  let contracts = capabilityRegistry.get(module);
  if (contracts === undefined) {
    contracts = new Map<string, CapabilityContract>();
    capabilityRegistry.set(module, contracts);
  }
  contracts.set(method, { argKinds: [...argKinds], handler });
}

function isCapability(m: Record<string, unknown>): boolean {
  const module = m.module as string; const method = m.method as string; const args = m.args as unknown[];
  if (typeof module !== 'string' || typeof method !== 'string' || !Array.isArray(args) || args.length > 8) return false;
  const contract = capabilityRegistry.get(module)?.get(method);
  if (contract === undefined) return false;
  if (args.length !== contract.argKinds.length) return false;
  for (let i = 0; i < args.length; i++) {
    const kind = contract.argKinds[i];
    if (kind === 'string' && (typeof args[i] !== 'string' || (args[i] as string).length > 20000)) return false;
    if (kind === 'number' && !integer(args[i])) return false;
    if (kind === 'millis' && !millisValue(args[i])) return false;
  }
  return true;
}

async function capabilityResult(module: string, method: string, args: unknown[]): Promise<unknown> {
  const contract = capabilityRegistry.get(module)?.get(method);
  if (contract === undefined) throw new Error('Unknown capability');
  return contract.handler(args);
}

export function decode(raw: unknown, direction: 'host' | 'page'): Message {
  requireValue(typeof raw === 'string' && raw.length <= MAX_BYTES && byteLength(raw) <= MAX_BYTES, 'Message byte bound');
  let depth = 0;
  let quoted = false;
  let escape = false;
  for (const c of raw as string) {
    if (quoted) { if (escape) escape = false; else if (c === '\\') escape = true; else if (c === '"') quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === '{' || c === '[') requireValue(++depth <= 32, 'Message depth');
    else if (c === '}' || c === ']') depth--;
  }
  const m = record(JSON.parse(raw as string));
  requireValue(m.v === 1 && integer(m.epoch, 1) && typeof m.kind === 'string', 'Envelope');
  const schemas: Record<string, string[]> = direction === 'page' ? {
    ready: [], snapshot: ['serial', 'snapshot'], capability: ['id', 'module', 'method', 'args'],
    accepted: ['id'], effect: ['phase', 'actionId'], error: ['id', 'error'], disposed: []
  } : {
    action: ['id', 'version', 'slot', 'payload'], published: ['serial', 'version'],
    reply: ['id', 'ok', 'value', 'error'], observe: ['id'], dispose: []
  };
  requireValue(Object.prototype.hasOwnProperty.call(schemas, m.kind as string), 'Unknown message kind');
  exact(m, ['v', 'epoch', 'kind', ...schemas[m.kind as string]]);
  if ('id' in m) requireValue(integer(m.id, m.kind === 'error' ? 0 : 1), 'Invalid operation id');
  if ('version' in m) requireValue(integer(m.version, 1), 'Invalid version');
  if ('serial' in m) requireValue(integer(m.serial, 1), 'Invalid snapshot serial');
  if ('snapshot' in m) checkSnapshot(m.snapshot);
  if (m.kind === 'action') requireValue(integer(m.slot) && (m.payload === null || typeof m.payload === 'string' || typeof m.payload === 'number' || typeof m.payload === 'boolean'), 'Action payload contract');
  if (m.kind === 'capability') requireValue(isCapability(m), 'Capability contract');
  if (m.kind === 'reply') requireValue(typeof m.ok === 'boolean' && text(m.error, 256) && (m.ok ? m.error === '' : m.error !== ''), 'Reply contract');
  if (m.kind === 'error') requireValue(text(m.error, 256) && m.error !== '', 'Error contract');
  if (m.kind === 'effect') requireValue(['completed', 'failed', 'exited'].includes(m.phase as string) && integer(m.actionId), 'Effect contract');
  return m as unknown as Message;
}
export function byteLength(value: string): number { return encodeURIComponent(value).replace(/%[0-9A-F]{2}|[^%]/g, 'x').length; }
export function encode(message: Message): string {
  return JSON.stringify(message);
}
export class Budget {
  private since = 0;
  private count = 0;
  private bytes = 0;
  admit(raw: string, now: number): void {
    if (now - this.since >= 1000) { this.since = now; this.count = 0; this.bytes = 0; }
    requireValue(++this.count <= MAX_RATE && (this.bytes += byteLength(raw)) <= 131072, 'Rate/byte budget');
  }
}
export function resourceName(url: string, method: string): string | null {
  if (method !== 'GET') return null;
  const name = SESSION_RESOURCES.find(name => url === ORIGIN + '/' + name);
  return name === undefined ? null : name;
}
export class ResourceGate {
  private requested = new Set<string>();
  admit(url: string, method: string, mainFrame: boolean): string | null {
    const name = resourceName(url, method);
    if (name === null || this.requested.has(name) || (name === 'bootstrap.html') !== mainFrame) return null;
    this.requested.add(name);
    return name;
  }
  complete(): boolean { return SESSION_RESOURCES.every(name => this.requested.has(name)); }
}
export function prop(node: Tree, name: string): Prop | undefined { return node.props.find(p => p.name === name); }
export function hasSlot(node: Tree, slot: number): boolean {
  return node.props.some(p => p.kind === 'action' && p.actionSlot === slot) || node.children.some(child => hasSlot(child, slot));
}
export function findActionSlot(node: Tree, accessibilityLabel: string): number {
  const label = prop(node, 'accessibilityLabel');
  if (label !== undefined && label.stringValue === accessibilityLabel) {
    for (const p of node.props) {
      if (p.kind === 'action') return p.actionSlot;
    }
  }
  for (const child of node.children) {
    const found = findActionSlot(child, accessibilityLabel);
    if (found >= 0) return found;
  }
  return -1;
}
export class HostSession {
  public active = true;
  public ready = false;
  public current: Snapshot | null = null;
  public serial = 0;
  public publishedSerial = 0;
  private ids = 0;
  private capabilityId = 0;
  // Direct renderer actions and observations have no public dispatch waiter.
  // An awaited action owns its settlement callback under the same bounded ID.
  private operations = new Map<number, ((error: string | null) => void) | null>();
  private pending = new Set<number>();
  private incoming = new Budget();
  private outgoing = new Budget();
  public epoch: number;
  private sendRaw: (raw: string) => void;
  private render: (snapshot: Snapshot, serial: number) => void;
  private status: (status: string) => void;
  private effect: (phase: string, actionId: number) => void;
  private later: (work: () => void) => void;

  constructor(epoch: number, sendRaw: (raw: string) => void,
    render: (snapshot: Snapshot, serial: number) => void,
    status: (status: string) => void,
    effect: (phase: string, actionId: number) => void,
    later: (work: () => void) => void) {
    this.epoch = epoch;
    this.sendRaw = sendRaw;
    this.render = render;
    this.status = status;
    this.effect = effect;
    this.later = later;
  }
  private send(kind: string, fields: Partial<Message> = {}): void {
    const raw = encode(Object.assign({v: 1, epoch: this.epoch, kind}, fields));
    this.outgoing.admit(raw, Date.now());
    this.sendRaw(raw);
  }
  receive(raw: unknown): void {
    if (!this.active) return;
    try {
      const m = decode(raw, 'page');
      requireValue(m.epoch === this.epoch, 'Stale epoch');
      this.incoming.admit(raw as string, Date.now());
      if (m.kind === 'ready') {
        requireValue(!this.ready, 'Duplicate ready');
        this.ready = true; this.status('Ready; experimental session-only'); return;
      }
      requireValue(this.ready, 'Readiness required');
      if (m.kind === 'snapshot') {
        requireValue(m.serial === this.serial + 1 && this.serial === this.publishedSerial &&
          (this.current === null || m.snapshot!.version >= this.current.version), 'Snapshot credit/version');
        this.current = m.snapshot!; this.serial = m.serial!;
        this.render(this.current, this.serial);
      } else if (m.kind === 'capability') {
        requireValue(m.id! > this.capabilityId && this.pending.size < MAX_PENDING, 'Capability queue/replay');
        this.capabilityId = m.id!; this.pending.add(m.id!);
        const serve = async () => {
          if (!this.active || !this.pending.delete(m.id!)) return;
          let ok = true; let value: unknown = null; let error = '';
          try { value = await capabilityResult(m.module!, m.method!, m.args!); }
          catch (e) { ok = false; error = e instanceof Error && e.message.length > 0 ? e.message.slice(0, 256) : 'HOST_FAILED'; }
          if (!this.active) return;
          try {
            const reply: Message = { v: 1, epoch: this.epoch, kind: 'reply', id: m.id, ok, value, error };
            const raw = encode(reply);
            requireValue(raw.length <= MAX_BYTES && byteLength(raw) <= MAX_BYTES, 'Capability result exceeds transport bound');
          } catch (failure) {
            ok = false;
            value = null;
            error = failure instanceof Error ? failure.message.slice(0, 256) : 'Capability result cannot be transported';
          }
          try { this.send('reply', {id: m.id, ok, value, error}); }
          catch (_) { this.close('Reply transport failed'); }
        };
        this.later(serve);
      } else if (m.kind === 'accepted' || m.kind === 'error') {
        if (m.id === 0) {
          this.close('Page fault: ' + m.error);
        } else {
          requireValue(this.operations.has(m.id!), 'Uncorrelated operation');
          const settle = this.operations.get(m.id!);
          this.operations.delete(m.id!);
          if (settle != null) settle(m.kind === 'accepted' ? null : m.error!);
          this.status(m.kind === 'accepted' ? 'Action processed; not effect completion or publication' : m.error!);
        }
      } else if (m.kind === 'effect') {
        this.status('Effect ' + m.phase);
        this.effect(m.phase as string, m.actionId as number);
      }
      else if (m.kind === 'disposed') this.close('Page session disposed; renderer exit unobserved');
    } catch (e) { this.close('Protocol rejected: ' + (e instanceof Error ? e.message.slice(0, 200) : 'unknown')); }
  }
  published(serial: number): void {
    if (!this.active) return;
    try {
      requireValue(this.ready && serial === this.serial && serial > this.publishedSerial && this.current !== null, 'Invalid native acceptance');
      this.send('published', {serial, version: this.current!.version});
      this.publishedSerial = serial;
      this.status('Native tree accepted v' + this.current!.version + (this.current!.fault ? '; ' + this.current!.fault : ''));
    } catch (_) { this.close('Native acceptance failed'); }
  }
  action(slot: number, version: number, payload: Payload = null): number {
    return this.sendAction(slot, version, payload, null);
  }
  dispatch(slot: number, version: number, payload: string | null): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.sendAction(slot, version, payload, (error: string | null) => {
        if (error === null) resolve();
        else reject(new Error(error));
      });
    });
  }
  private sendAction(slot: number, version: number, payload: Payload, settle: ((error: string | null) => void) | null): number {
    if (!this.active || !this.ready || this.current === null || this.serial !== this.publishedSerial ||
        this.current!.version !== version || !hasSlot(this.current!.tree, slot) || this.operations.size >= MAX_PENDING) {
      console.info('DEAL_ACTION reject active=' + this.active + ' ready=' + this.ready + ' serial=' + this.serial +
        ' published=' + this.publishedSerial + ' curVer=' + (this.current === null ? -1 : this.current.version) +
        ' ver=' + version + ' slot=' + slot);
      requireValue(false, 'Action not ready/stale');
    }
    const id = ++this.ids;
    this.operations.set(id, settle);
    try { this.send('action', {id, version, slot, payload}); }
    catch (_) { this.close('Action transport failed'); }
    return id;
  }
  observe(): void {
    requireValue(this.active && this.ready && this.operations.size < MAX_PENDING, 'Observe not ready');
    const id = ++this.ids; this.operations.set(id, null);
    try { this.send('observe', {id}); }
    catch (_) { this.close('Observation transport failed'); }
  }
  close(reason: string): void {
    if (!this.active) return;
    this.active = false; this.ready = false; this.pending.clear(); this.current = null;
    const message = reason.slice(0, 256);
    for (const settle of this.operations.values()) {
      if (settle !== null) settle(message);
    }
    this.operations.clear();
    try { this.send('dispose'); } catch (_) {}
    this.status(message);
  }
}
