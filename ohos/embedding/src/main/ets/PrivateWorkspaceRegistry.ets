// Internal storage owner for one trusted application filesDir namespace.
// The host owns preparation, compatibility/admission decisions, drivers and
// Session lifetimes; this class only owns durable records and their bytes.
import { SavedRecordCodec } from './SavedRecord';
import { SavedWorkspace, SavedWorkspaceSource, WORKSPACE_ORIGIN_AI_SOURCE,
  WORKSPACE_ORIGIN_CATALOGUE } from './SavedWorkspace';
import { PrivateRecordFailure, PrivateRecordFile } from './PrivateRecordFile';
import { PrivateWorkspaceFile, SavedWorkspaceSourceRead } from './PrivateWorkspaceFile';

// Exact controller bootstrap wire shape; intentionally no locator, target,
// compatibility verdict or state checkpoint crosses into the inventory.
export class BootstrapExperience {
  readonly id: string;
  readonly title: string;
  readonly origin: string;
  readonly attempts: number;

  constructor(source: SavedWorkspaceSource) {
    this.id = source.id;
    this.title = source.title;
    this.origin = source.origin === WORKSPACE_ORIGIN_AI_SOURCE ? 'generated' :
      source.origin === WORKSPACE_ORIGIN_CATALOGUE ? 'catalogue' : 'supplied';
    this.attempts = source.attempts;
  }
}

export class BootstrapSource {
  readonly deal: string;
  readonly dealui: string;

  constructor(source: SavedWorkspaceSource) {
    this.deal = source.source.deal;
    this.dealui = source.source.ui;
  }
}

export class BootstrapSaved {
  readonly experience: BootstrapExperience;
  readonly source: BootstrapSource;

  constructor(source: SavedWorkspaceSource) {
    this.experience = new BootstrapExperience(source);
    this.source = new BootstrapSource(source);
  }
}

class RegistryEntry {
  readonly name: string;
  bytes: ArrayBuffer;

  constructor(name: string, bytes: ArrayBuffer) {
    this.name = name;
    this.bytes = bytes;
  }
}

export class OpenedPrivateWorkspaces {
  readonly registry: PrivateWorkspaceRegistry;
  readonly saved: BootstrapSaved[];

  constructor(registry: PrivateWorkspaceRegistry, saved: BootstrapSaved[]) {
    this.registry = registry;
    this.saved = saved;
  }
}

export class PrivateWorkspaceRegistry {
  private readonly filesDir: string;
  private readonly maximumEntries: number;
  private readonly maximumBytes: number;
  private readonly maximumUnits: number;
  private readonly records: SavedRecordCodec;
  private readonly entries: Map<string, RegistryEntry> = new Map<string, RegistryEntry>();
  // An issued identity is never reused in this host lifetime. In particular a
  // late checkpoint or create cannot revive a forgotten Experience.
  private readonly forgotten: Set<string> = new Set<string>();
  private tail: Promise<void> = Promise.resolve();
  private requiresReopen: boolean = false;

  private constructor(filesDir: string, maximumEntries: number, maximumBytes: number,
    maximumUnits: number, records: SavedRecordCodec) {
    this.filesDir = filesDir;
    this.maximumEntries = maximumEntries;
    this.maximumBytes = maximumBytes;
    this.maximumUnits = maximumUnits;
    this.records = records;
  }

  // Cold scan before admitting operations. No partial registry is returned on
  // unreadable metadata/source, duplicate decoded identities or overflow.
  static async open(filesDir: string, maximumEntries: number, maximumBytes: number,
    maximumUnits: number, records: SavedRecordCodec): Promise<OpenedPrivateWorkspaces> {
    const registry: PrivateWorkspaceRegistry = new PrivateWorkspaceRegistry(filesDir, maximumEntries,
      maximumBytes, maximumUnits, records);
    // Validate bounds even for an empty namespace using the same file/codec
    // constructor as every actual entry (does not access the filesystem).
    registry.file('bounds');
    const names: string[] = await PrivateRecordFile.listNames(filesDir, maximumEntries);
    const saved: BootstrapSaved[] = [];
    for (const name of names) {
      const file: PrivateWorkspaceFile = registry.file(name);
      const read: SavedWorkspaceSourceRead | null = await file.readSource();
      if (read === null) throw new PrivateRecordFailure('Listed private workspace is missing');
      if (registry.entries.has(read.source.id)) {
        throw new PrivateRecordFailure('Duplicate saved Experience identity');
      }
      registry.entries.set(read.source.id, new RegistryEntry(name, read.bytes));
      saved.push(new BootstrapSaved(read.source));
    }
    // Android sorts by title. Tie-break with identity for a stable inventory.
    saved.sort((a: BootstrapSaved, b: BootstrapSaved): number => {
      if (a.experience.title !== b.experience.title) return a.experience.title < b.experience.title ? -1 : 1;
      if (a.experience.id === b.experience.id) return 0;
      return a.experience.id < b.experience.id ? -1 : 1;
    });
    return new OpenedPrivateWorkspaces(registry, saved);
  }

  private file(name: string): PrivateWorkspaceFile {
    return new PrivateWorkspaceFile(this.filesDir, name, this.maximumBytes, this.maximumUnits, this.records);
  }

  private entry(id: string): RegistryEntry {
    const entry: RegistryEntry | undefined = this.entries.get(id);
    if (entry === undefined) throw new PrivateRecordFailure('Unknown saved Experience');
    return entry;
  }

  // One FIFO for disk operations from the owning host event loop. Check the
  // owner at execution, not enqueue, so already queued work cannot act on
  // stale inventory after a mutation with an unconfirmed durable result.
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result: Promise<T> = this.tail.then(async (): Promise<T> => {
      if (this.requiresReopen) throw new PrivateRecordFailure('Private workspace registry must be reopened');
      try {
        return await operation();
      } catch (error) {
        if (error instanceof PrivateRecordFailure && error.unconfirmedMutation) this.requiresReopen = true;
        throw error as Error;
      }
    });
    this.tail = result.then((): void => {}, (): void => {});
    return result;
  }

  // Strict read: the host must still compare the decoded compatibility record
  // to current shipped identity/contracts and check the actual target/source.
  // Do not adopt another writer's changed bytes through an ordinary read.
  read(id: string): Promise<SavedWorkspace> {
    return this.serialize(async (): Promise<SavedWorkspace> => {
      const entry: RegistryEntry = this.entry(id);
      return await this.file(entry.name).readExpected(entry.bytes);
    });
  }

  // First persist only; caller supplies the issued ID, a safe private locator,
  // and the checked whole workspace with an explicit issued target and record.
  create(name: string, workspace: SavedWorkspace): Promise<void> {
    return this.serialize(async (): Promise<void> => {
      if (this.entries.has(workspace.id) || this.forgotten.has(workspace.id)) {
        throw new PrivateRecordFailure('Saved Experience identity already issued');
      }
      if (this.entries.size >= this.maximumEntries) throw new PrivateRecordFailure('Saved workspace entry bound exceeded');
      for (const entry of this.entries.values()) {
        if (entry.name === name) throw new PrivateRecordFailure('Saved workspace locator already owned');
      }
      const file: PrivateWorkspaceFile = this.file(name);
      const bytes: ArrayBuffer = await file.create(workspace);
      this.entries.set(workspace.id, new RegistryEntry(name, bytes));
    });
  }

  // Serialized exact-byte replacement changes only the opaque checkpoint.
  // After a successful write use its returned bytes, not a re-read that might
  // silently adopt somebody else's intervening version.
  checkpoint(id: string, value: string | null): Promise<void> {
    return this.serialize(async (): Promise<void> => {
      const entry: RegistryEntry = this.entry(id);
      entry.bytes = await this.file(entry.name).checkpoint(entry.bytes, value);
    });
  }

  // The caller has already closed/flushed runtime owners. A failed delete is
  // observable; do not announce success or recreate from a missing file.
  forget(id: string): Promise<void> {
    return this.serialize(async (): Promise<void> => {
      const entry: RegistryEntry = this.entry(id);
      await this.file(entry.name).remove(entry.bytes);
      this.entries.delete(id);
      this.forgotten.add(id);
    });
  }
}
