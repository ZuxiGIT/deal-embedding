// Internal composition of the saved-workspace codec over the existing
// private record file. It owns no controller policy: callers supply complete
// workspace values, exact previously read bytes and their own bounds. A
// missing file is absence; an existing unreadable file is never treated as a
// fresh workspace or silently discarded.
import util from '@ohos.util';
import { SavedRecordCodec } from './SavedRecord';
import { SavedWorkspace, SavedWorkspaceCodec, SavedWorkspaceFailure, SavedWorkspaceSource } from './SavedWorkspace';
import { PrivateRecordFailure, PrivateRecordFile, equalRecordBytes } from './PrivateRecordFile';

// A storage locator and the identity recorded inside it are different facts.
// A name is a safe file component, not necessarily an Experience ID.
export class SavedWorkspaceLocation {
  readonly name: string;
  readonly id: string;

  constructor(name: string, id: string) {
    this.name = name;
    this.id = id;
  }
}

// The exact bytes a caller must present to replace or update this record,
// beside the decoded value they produced.
export class SavedWorkspaceRead {
  readonly bytes: ArrayBuffer;
  readonly workspace: SavedWorkspace;

  constructor(bytes: ArrayBuffer, workspace: SavedWorkspace) {
    this.bytes = bytes;
    this.workspace = workspace;
  }
}

export class SavedWorkspaceSourceRead {
  readonly bytes: ArrayBuffer;
  readonly source: SavedWorkspaceSource;

  constructor(bytes: ArrayBuffer, source: SavedWorkspaceSource) {
    this.bytes = bytes;
    this.source = source;
  }
}

export class PrivateWorkspaceFile {
  private readonly file: PrivateRecordFile;
  private readonly codec: SavedWorkspaceCodec;

  constructor(filesDir: string, name: string, maximumBytes: number, maximumUnits: number,
    records: SavedRecordCodec) {
    this.file = new PrivateRecordFile(filesDir, name, maximumBytes);
    this.codec = new SavedWorkspaceCodec(maximumUnits, records);
  }

  // Cold scan only: the caller must own the entire private record namespace
  // in filesDir for workspaces and keep it quiescent during enumeration. Use
  // the decoded ID, not the file name. Read one bounded record at a time and
  // retain only its locator and ID; no compatibility or ordering policy here.
  static async listLocations(filesDir: string, maximumEntries: number, maximumBytes: number,
    maximumUnits: number, records: SavedRecordCodec): Promise<SavedWorkspaceLocation[]> {
    // Validate byte and text bounds even for an empty directory.
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) {
      throw new PrivateRecordFailure('Invalid private record byte bound');
    }
    const codec: SavedWorkspaceCodec = new SavedWorkspaceCodec(maximumUnits, records);
    const names: string[] = await PrivateRecordFile.listNames(filesDir, maximumEntries);
    const locations: SavedWorkspaceLocation[] = [];
    for (const name of names) {
      const file: PrivateRecordFile = new PrivateRecordFile(filesDir, name, maximumBytes);
      const bytes: ArrayBuffer | null = await file.read();
      if (bytes === null) throw new PrivateRecordFailure('Listed private workspace is missing');
      locations.push(new SavedWorkspaceLocation(name, codec.decodeId(workspaceText(bytes))));
    }
    return locations;
  }

  // Absence is null. Existing bytes, including empty or unsupported ones, are
  // read and decoded: a failure rejects instead of returning a fresh record.
  async read(): Promise<SavedWorkspaceRead | null> {
    const bytes: ArrayBuffer | null = await this.file.read();
    if (bytes === null) return null;
    return new SavedWorkspaceRead(bytes, this.codec.decode(workspaceText(bytes)));
  }

  async readExpected(expected: ArrayBuffer): Promise<SavedWorkspace> {
    const exact: ArrayBuffer = expected.slice(0);
    const bytes: ArrayBuffer | null = await this.file.read();
    if (bytes === null || !equalRecordBytes(exact, bytes)) {
      throw new PrivateRecordFailure('Private workspace no longer matches expected bytes');
    }
    return this.codec.decode(workspaceText(bytes));
  }

  // Cold bootstrap needs source and metadata, not a compatibility verdict.
  // Retain the exact bytes as the subsequent deletion/write precondition.
  async readSource(): Promise<SavedWorkspaceSourceRead | null> {
    const bytes: ArrayBuffer | null = await this.file.read();
    if (bytes === null) return null;
    return new SavedWorkspaceSourceRead(bytes, this.codec.decodeSource(workspaceText(bytes)));
  }

  async remove(expected: ArrayBuffer): Promise<void> {
    // Readable metadata/source suffices for explicit forget; do not require
    // compatible state to remove an explicitly selected saved Experience.
    const exact: ArrayBuffer = expected.slice(0);
    this.codec.decodeSource(workspaceText(exact));
    await this.file.remove(exact);
  }

  // First persist only; refuses to replace any existing record. This is a new
  // write, so the codec requires the explicit issued screen/chat/card target.
  async create(workspace: SavedWorkspace): Promise<ArrayBuffer> {
    const bytes: ArrayBuffer = utf8(this.codec.encode(workspace));
    await this.file.create(bytes);
    return bytes;
  }

  // Replace the complete record after validating the exact bytes previously
  // read. This is a new write, so the codec requires the issued target; it
  // never merges fields, creates a missing record or truncates.
  async replace(expected: ArrayBuffer, workspace: SavedWorkspace): Promise<ArrayBuffer> {
    const bytes: ArrayBuffer = utf8(this.codec.encode(workspace));
    await this.file.replace(expected, bytes);
    return bytes;
  }

  // Ordinary checkpoint update. The retained source, metadata and
  // compatibility record are decoded from the exact `expected` bytes that are
  // also the PrivateRecordFile replacement precondition, so a separately
  // supplied workspace cannot be mixed in. Only the opaque checkpoint changes.
  // A null checkpoint means none was available in this update, so the existing
  // text is preserved rather than cleared; '' is an explicit empty checkpoint.
  // A historical null/empty target is preserved as a stored fact; this does
  // not admit or mount anything.
  async checkpoint(expected: ArrayBuffer, value: string | null): Promise<ArrayBuffer> {
    const exact: ArrayBuffer = expected.slice(0);
    const existing: SavedWorkspace = this.codec.decode(workspaceText(exact));
    const bytes: ArrayBuffer = utf8(this.codec.encodeHistorical(existing.withCheckpoint(value)));
    await this.file.replace(exact, bytes);
    return bytes;
  }
}

function workspaceText(bytes: ArrayBuffer): string {
  try {
    return util.TextDecoder.create('utf-8', { fatal: true, ignoreBOM: true })
      .decodeToString(new Uint8Array(bytes));
  } catch (_) {
    // Invalid UTF-8 cannot carry the exact source pair; it is unreadable
    // data, not absence, and the stored bytes stay untouched.
    throw new SavedWorkspaceFailure('INCOMPATIBLE_SOURCE',
      'Saved workspace is unreadable: it is not UTF-8 text');
  }
}

// UTF-8 encodes into an exactly sized ArrayBuffer; the encoder's backing buffer
// may be larger than the payload.
function utf8(text: string): ArrayBuffer {
  const bytes: Uint8Array = new util.TextEncoder().encodeInto(text);
  const exact: ArrayBuffer = new ArrayBuffer(bytes.length);
  const view: Uint8Array = new Uint8Array(exact);
  for (let i: number = 0; i < bytes.length; i++) view[i] = bytes[i];
  return exact;
}
