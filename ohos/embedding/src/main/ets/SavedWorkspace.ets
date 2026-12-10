// Internal version-1 saved-workspace codec. One record carries the exact
// source pair, title/id/origin/attempts, the explicit target, the existing
// compatibility/request record and the opaque authoritative checkpoint text.
// It is storage data only: it does not decide compatibility, decode checkpoint
// values, merge arbitrary sources or state, or route a live Session.
import { SavedRecord, SavedRecordCodec } from './SavedRecord';

export const SAVED_WORKSPACE_VERSION: number = 1;
export const WORKSPACE_ORIGIN_AI_SOURCE: string = 'AI_SOURCE';
export const WORKSPACE_ORIGIN_CATALOGUE: string = 'CATALOGUE';
export const WORKSPACE_ORIGIN_SAVED_SOURCE: string = 'SAVED_SOURCE';

const WORKSPACE_TARGET_SCREEN: string = 'screen';
const WORKSPACE_TARGET_CHAT: string = 'chat';
const WORKSPACE_TARGET_CARD: string = 'card';

const INCOMPATIBLE: string = 'INCOMPATIBLE_SOURCE';

export class SavedWorkspaceFailure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// The exact accepted source pair, never normalized or re-encoded separately.
export class SavedSource {
  readonly deal: string;
  readonly ui: string;

  constructor(deal: string, ui: string) {
    this.deal = deal;
    this.ui = ui;
  }
}

// Source inventory is independent of compatibility/target/checkpoint decoding.
// Keep the shared metadata/source parser in this codec for both read paths.
export class SavedWorkspaceSource {
  readonly id: string;
  readonly title: string;
  readonly origin: string;
  readonly attempts: number;
  readonly source: SavedSource;

  constructor(id: string, title: string, origin: string, attempts: number, source: SavedSource) {
    this.id = id;
    this.title = title;
    this.origin = origin;
    this.attempts = attempts;
    this.source = source;
  }
}

// One whole saved record. The target is the explicit issued screen/chat/card
// target of a new write. A record decoded from earlier storage may instead
// carry null (also a missing key) or an empty string: those historical facts
// are preserved exactly by an ordinary checkpoint update and do not imply
// admission or a live Session. The checkpoint is opaque text: it may be a codec
// document, a fragment or an unsupported value, and is never interpreted here.
export class SavedWorkspace extends SavedWorkspaceSource {
  readonly target: string | null;
  readonly record: SavedRecord;
  readonly checkpoint: string | null;

  constructor(id: string, title: string, origin: string, attempts: number, target: string | null,
    source: SavedSource, record: SavedRecord, checkpoint: string | null) {
    super(id, title, origin, attempts, source);
    this.target = target;
    this.record = record;
    this.checkpoint = checkpoint;
  }

  // Ordinary checkpoint update: carry the unchanged source, metadata and
  // compatibility record, and replace only the opaque checkpoint. A null
  // checkpoint means none was available in this update, so the existing text
  // is preserved rather than cleared; '' is an explicit empty checkpoint.
  withCheckpoint(checkpoint: string | null): SavedWorkspace {
    return new SavedWorkspace(this.id, this.title, this.origin, this.attempts, this.target,
      new SavedSource(this.source.deal, this.source.ui), this.record,
      checkpoint === null ? this.checkpoint : checkpoint);
  }
}

function objectValue(value: Object | null | undefined): Record<string, Object | null> | null {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, Object | null>;
}

function text(value: Object | null | undefined, name: string): string {
  if (typeof value !== 'string') {
    throw new SavedWorkspaceFailure(INCOMPATIBLE, 'Saved workspace ' + name + ' is not text');
  }
  return value as string;
}

function requiredText(value: Object | null | undefined, name: string): string {
  if (value === null || value === undefined) {
    throw new SavedWorkspaceFailure(INCOMPATIBLE, 'Saved workspace ' + name + ' is missing');
  }
  return text(value, name);
}

function optionalText(value: Object | null | undefined, fallback: string, name: string): string {
  if (value === null || value === undefined) return fallback;
  return text(value, name);
}

function nullableText(value: Object | null | undefined, name: string): string | null {
  if (value === null || value === undefined) return null;
  return text(value, name);
}

function attemptsValue(value: Object | null | undefined): number {
  if (value === null || value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new SavedWorkspaceFailure(INCOMPATIBLE, 'Saved workspace attempts is not an integer');
  }
  const attempts: number = value as number;
  // Android reads an absent or negative stored attempt count as zero.
  return attempts <= 0 ? 0 : attempts;
}

// A write records only a count it can state exactly. Historical negatives are
// read as zero by attemptsValue; they are never written back as negatives.
function writableAttempts(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new SavedWorkspaceFailure(INCOMPATIBLE,
      'Saved workspace attempts is not a nonnegative safe integer');
  }
  return value === 0 ? 0 : value;
}

// A new write names the host-issued target; there is no default. The historical
// update path (encodeHistorical) instead preserves whatever fact was decoded.
function issuedTarget(target: string | null): string {
  if (target === WORKSPACE_TARGET_SCREEN || target === WORKSPACE_TARGET_CHAT
    || target === WORKSPACE_TARGET_CARD) return target;
  throw new SavedWorkspaceFailure(INCOMPATIBLE,
    'Saved workspace target is not an issued screen, chat or card target');
}

function originValue(value: Object | null | undefined): string {
  if (value === null || value === undefined) return WORKSPACE_ORIGIN_SAVED_SOURCE;
  if (typeof value !== 'string') throw new SavedWorkspaceFailure(INCOMPATIBLE, 'Saved workspace origin is not text');
  const origin: string = value as string;
  if (origin === WORKSPACE_ORIGIN_AI_SOURCE || origin === WORKSPACE_ORIGIN_CATALOGUE
    || origin === WORKSPACE_ORIGIN_SAVED_SOURCE) return origin;
  // Android maps an unrecognized stored origin to a supplied source.
  return WORKSPACE_ORIGIN_SAVED_SOURCE;
}

function knownOrigin(origin: string): string {
  if (origin === WORKSPACE_ORIGIN_AI_SOURCE || origin === WORKSPACE_ORIGIN_CATALOGUE
    || origin === WORKSPACE_ORIGIN_SAVED_SOURCE) return origin;
  throw new SavedWorkspaceFailure(INCOMPATIBLE, 'Saved workspace origin is not a known origin');
}

class SourceWire {
  readonly deal: string;
  readonly ui: string;

  constructor(deal: string, ui: string) {
    this.deal = deal;
    this.ui = ui;
  }
}

class WorkspaceWire {
  readonly version: number;
  readonly id: string;
  readonly title: string;
  readonly origin: string;
  readonly attempts: number;
  readonly target: string | null;
  readonly source: SourceWire;
  readonly record: Object;
  readonly checkpoint: string | null;

  constructor(workspace: SavedWorkspace, record: Object, attempts: number, target: string | null) {
    this.version = SAVED_WORKSPACE_VERSION;
    this.id = workspace.id;
    this.title = workspace.title;
    this.origin = workspace.origin;
    this.attempts = attempts;
    this.target = target;
    this.source = new SourceWire(workspace.source.deal, workspace.source.ui);
    this.record = record;
    this.checkpoint = workspace.checkpoint;
  }
}

// Bound the whole encoded record in UTF-16 units before JSON.stringify, so a
// caller cannot force an unbounded intermediate allocation. The record text is
// also counted even though it is embedded as an object.
class WorkspaceBudget {
  private remaining: number;

  constructor(maximumUnits: number) {
    this.remaining = maximumUnits;
  }

  addText(value: string): void {
    this.remaining -= value.length + 2;
    if (this.remaining < 0) throw new SavedWorkspaceFailure(INCOMPATIBLE, 'Saved workspace exceeds text bound');
  }

  addRecord(value: string): void {
    this.remaining -= value.length;
    if (this.remaining < 0) throw new SavedWorkspaceFailure(INCOMPATIBLE, 'Saved workspace exceeds text bound');
  }
}

// The trusted caller supplies the bound and the already-configured record
// codec. This codec never reads a file, hashes a contract, looks up shipped
// facts or interprets the checkpoint text.
export class SavedWorkspaceCodec {
  private readonly maximumUnits: number;
  private readonly records: SavedRecordCodec;

  constructor(maximumUnits: number, records: SavedRecordCodec) {
    if (!Number.isSafeInteger(maximumUnits) || maximumUnits <= 0) {
      throw new SavedWorkspaceFailure(INCOMPATIBLE, 'Invalid saved workspace text bound');
    }
    this.maximumUnits = maximumUnits;
    this.records = records;
  }

  private checkLength(value: string): void {
    if (value.length > this.maximumUnits) {
      throw new SavedWorkspaceFailure(INCOMPATIBLE, 'Saved workspace exceeds text bound');
    }
  }

  // New writes require the explicit issued target; attempts must be a
  // nonnegative safe integer.
  encode(workspace: SavedWorkspace): string {
    return this.encodeWire(workspace, issuedTarget(workspace.target));
  }

  // Updates of a record decoded from storage keep its historical target fact
  // exactly (including null, a missing key read as null, and ''). The caller
  // must have decoded this workspace from the same bytes it presents as the
  // replacement precondition; this path admits nothing and routes nothing.
  encodeHistorical(workspace: SavedWorkspace): string {
    return this.encodeWire(workspace, workspace.target);
  }

  private encodeWire(workspace: SavedWorkspace, target: string | null): string {
    const origin: string = knownOrigin(workspace.origin);
    const attempts: number = writableAttempts(workspace.attempts);
    const recordText: string = this.records.encode(workspace.record);
    const budget: WorkspaceBudget = new WorkspaceBudget(this.maximumUnits);
    budget.addText(workspace.id);
    budget.addText(workspace.title);
    budget.addText(origin);
    budget.addText(workspace.source.deal);
    budget.addText(workspace.source.ui);
    if (target !== null) budget.addText(target);
    if (workspace.checkpoint !== null) budget.addText(workspace.checkpoint);
    budget.addRecord(recordText);
    const record: Object = JSON.parse(recordText) as Object;
    const encoded: string = JSON.stringify(new WorkspaceWire(workspace, record, attempts, target));
    this.checkLength(encoded);
    return encoded;
  }

  // Inventory needs identity, not source compatibility or restorable state.
  // Earlier Android storage could list a workspace without a saved record.
  decodeId(value: string): string {
    return requiredText(this.decodeEnvelope(value)['id'], 'id');
  }

  private decodeEnvelope(value: string): Record<string, Object | null> {
    this.checkLength(value);
    let root: Record<string, Object | null> | null;
    try {
      root = objectValue(JSON.parse(value) as Object | null);
    } catch (_) {
      root = null;
    }
    if (root === null) throw new SavedWorkspaceFailure(INCOMPATIBLE, 'Saved workspace is unreadable: it is not JSON');
    if (root['version'] !== SAVED_WORKSPACE_VERSION) {
      throw new SavedWorkspaceFailure(INCOMPATIBLE, 'Saved workspace is incompatible: unknown saved-workspace version');
    }
    return root;
  }

  // Bootstrap retains readable sources even when strict decoding will reject
  // the compatibility record, historical target or checkpoint.
  decodeSource(value: string): SavedWorkspaceSource {
    return this.sourceFromEnvelope(this.decodeEnvelope(value));
  }

  private sourceFromEnvelope(root: Record<string, Object | null>): SavedWorkspaceSource {
    const id: string = requiredText(root['id'], 'id');
    const title: string = optionalText(root['title'], 'Workspace', 'title');
    const origin: string = originValue(root['origin']);
    const attempts: number = attemptsValue(root['attempts']);
    const rawSource: Record<string, Object | null> | null = objectValue(root['source']);
    if (rawSource === null) {
      throw new SavedWorkspaceFailure(INCOMPATIBLE, 'Saved workspace is incompatible: it records no source pair');
    }
    const source: SavedSource = new SavedSource(requiredText(rawSource['deal'], 'source deal'),
      requiredText(rawSource['ui'], 'source ui'));
    return new SavedWorkspaceSource(id, title, origin, attempts, source);
  }

  decode(value: string): SavedWorkspace {
    const root: Record<string, Object | null> = this.decodeEnvelope(value);
    const retained: SavedWorkspaceSource = this.sourceFromEnvelope(root);
    const target: string | null = nullableText(root['target'], 'target');
    const rawRecord: Record<string, Object | null> | null = objectValue(root['record']);
    if (rawRecord === null) {
      throw new SavedWorkspaceFailure(INCOMPATIBLE, 'Saved workspace is incompatible: it records no saved record');
    }
    const record: SavedRecord = this.records.decode(JSON.stringify(rawRecord));
    const checkpoint: string | null = nullableText(root['checkpoint'], 'checkpoint');
    return new SavedWorkspace(retained.id, retained.title, retained.origin, retained.attempts, target,
      retained.source, record, checkpoint);
  }
}
