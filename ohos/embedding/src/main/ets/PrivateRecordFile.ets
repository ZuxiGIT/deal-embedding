import fs from '@ohos.file.fs';
import { BusinessError } from '@ohos.base';

const NO_SUCH_FILE: number = 13900002;
const RECORD_PREFIX: string = 'deal-embedding-';
const RECORD_SUFFIX: string = '.record';
// Native listFile stores its limit and match count in signed 32-bit ints.
const MAX_NATIVE_LIST_COUNT: number = 2147483647;

function isRecordName(name: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(name);
}

export function equalRecordBytes(left: ArrayBuffer, right: ArrayBuffer): boolean {
  if (left.byteLength !== right.byteLength) return false;
  const a: Uint8Array = new Uint8Array(left);
  const b: Uint8Array = new Uint8Array(right);
  for (let i: number = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class PrivateRecordFailure extends Error {
  readonly code: string = 'STORAGE_FAILED';

  // A successful directory-entry mutation followed by an error leaves the
  // durable result unconfirmed. Owners must not continue from stale inventory.
  readonly unconfirmedMutation: boolean;

  constructor(message: string, unconfirmedMutation: boolean = false) {
    super(message);
    this.unconfirmedMutation = unconfirmedMutation;
  }
}

// Internal, schema-neutral private-file mechanism. The saved-workspace
// codec supplies and validates the complete bytes; existence is not evidence
// of compatible state, successful preparation, or permission to mount.
// filesDir must be the trusted host's existing local application filesDir.
// Cooperating writers use the same permanent lock file; never unlink it.
export class PrivateRecordFile {
  private readonly directory: string;
  private readonly path: string;
  private readonly maximumBytes: number;

  constructor(filesDir: string, name: string, maximumBytes: number) {
    if (filesDir.length === 0 || !isRecordName(name) ||
      !Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) {
      throw new PrivateRecordFailure('Invalid private record location or byte bound');
    }
    this.directory = filesDir;
    this.path = filesDir + '/' + RECORD_PREFIX + name + RECORD_SUFFIX;
    this.maximumBytes = maximumBytes;
  }

  // Bound the SDK result before allocation on the ArkTS side. Ask for one
  // extra match so hitting the bound never masquerades as a complete list.
  static async listNames(filesDir: string, maximumEntries: number): Promise<string[]> {
    if (filesDir.length === 0 || !Number.isInteger(maximumEntries) || maximumEntries <= 0 ||
      maximumEntries > MAX_NATIVE_LIST_COUNT - 1) {
      throw new PrivateRecordFailure('Invalid private record directory or entry bound');
    }
    let entries: string[];
    try {
      const parent: fs.Stat = await fs.lstat(filesDir);
      if (!parent.isDirectory()) throw new PrivateRecordFailure('Private record directory unavailable');
      entries = await fs.listFile(filesDir, {
        recursion: false,
        listNum: maximumEntries + 1,
        filter: { displayName: [RECORD_PREFIX + '*' + RECORD_SUFFIX] },
      });
    } catch (_) {
      throw new PrivateRecordFailure('Cannot enumerate private records');
    }
    if (entries.length > maximumEntries) {
      throw new PrivateRecordFailure('Private record listing exceeds entry bound');
    }
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.startsWith(RECORD_PREFIX) || !entry.endsWith(RECORD_SUFFIX)) {
        throw new PrivateRecordFailure('Unexpected private record listing entry');
      }
      const name: string = entry.slice(RECORD_PREFIX.length, entry.length - RECORD_SUFFIX.length);
      if (!isRecordName(name)) throw new PrivateRecordFailure('Unreadable private record name');
      names.push(name);
    }
    return names;
  }

  private async exists(): Promise<boolean> {
    try {
      await fs.lstat(this.path);
      return true;
    } catch (error) {
      // Only an explicit missing entry is absence. Permission, I/O and
      // unsupported locations must not be mistaken for a fresh Experience.
      if ((error as BusinessError).code === NO_SUCH_FILE) return false;
      throw new PrivateRecordFailure('Cannot determine whether private record exists');
    }
  }

  // No normalization, JSON interpretation, migration or deletion. Even empty
  // or unsupported bytes belong to an existing record, not a fresh start.
  async read(): Promise<ArrayBuffer | null> {
    try {
      const parent: fs.Stat = await fs.lstat(this.directory);
      if (!parent.isDirectory()) throw new PrivateRecordFailure('Private record directory unavailable');
      if (!await this.exists()) return null;
      const file: fs.File = await fs.open(this.path, fs.OpenMode.READ_ONLY | fs.OpenMode.NOFOLLOW | fs.OpenMode.NONBLOCK);
      try {
        const info: fs.Stat = await fs.stat(file.fd);
        if (!info.isFile() || info.size > this.maximumBytes || !Number.isSafeInteger(info.size) || info.size < 0) {
          throw new PrivateRecordFailure('Invalid or oversized private record; bytes preserved');
        }
        // Read one extra byte to refuse changed/trailing data, not truncate it.
        const buffer: ArrayBuffer = new ArrayBuffer(info.size + 1);
        const count: number = await fs.read(file.fd, buffer);
        if (count !== info.size) throw new PrivateRecordFailure('Incomplete private record read');
        return buffer.slice(0, count);
      } finally {
        await fs.close(file);
      }
    } catch (_) {
      throw new PrivateRecordFailure('Cannot read private record; stored data preserved');
    }
  }

  // First persist only. Reject rather than replace *any* existing
  // destination, even identical bytes.
  async create(value: ArrayBuffer): Promise<void> {
    await this.publish(value, null);
  }

  // Replace the complete record, never merge or create it. The caller must
  // validate the previously read bytes with its codec before requesting an
  // update. Compare those exact bytes while holding the writer lock so a
  // later version is not silently replaced. This is not a restore or forget API.
  async replace(expected: ArrayBuffer, value: ArrayBuffer): Promise<void> {
    await this.publish(value, expected);
  }

  // Forget only the exact existing record, never the permanent writer lock
  // or other entries. A successful unlink is not confirmation until the
  // directory has been synced. No retries infer success from absence.
  async remove(expected: ArrayBuffer): Promise<void> {
    let mutated: boolean = false;
    try {
      if (expected.byteLength > this.maximumBytes) {
        throw new PrivateRecordFailure('Invalid private record byte length');
      }
      const previous: ArrayBuffer = expected.slice(0);
      await this.withWriter(async (): Promise<void> => {
        await this.requireCurrent(previous);
        await fs.unlink(this.path);
        mutated = true;
        await this.syncDirectory();
      });
    } catch (_) {
      throw new PrivateRecordFailure('Cannot remove private record; deletion not confirmed', mutated);
    }
  }

  // Successful completion requires full write, fsync, close, rename and parent
  // directory sync. A failure after rename may leave a complete record; the
  // caller must report failure, not delete it or retry as a fresh start.
  private async publish(value: ArrayBuffer, expected: ArrayBuffer | null): Promise<void> {
    let mutated: boolean = false;
    try {
      if (value.byteLength === 0 || value.byteLength > this.maximumBytes ||
        (expected !== null && expected.byteLength > this.maximumBytes)) {
        throw new PrivateRecordFailure('Invalid private record byte length');
      }
      // Copy before the first await so caller buffers cannot change after
      // admission. The writer lock holds the precondition through publication.
      const bytes: ArrayBuffer = value.slice(0);
      const previous: ArrayBuffer | null = expected === null ? null : expected.slice(0);
      await this.withWriter(async (): Promise<void> => {
        if (previous === null) {
          if (await this.exists()) throw new PrivateRecordFailure('Private record already exists');
        } else {
          await this.requireCurrent(previous);
        }
        const staging: string = await fs.mkdtemp(this.path + '.pending-XXXXXX');
        try {
          const temporary: string = staging + '/record';
          const file: fs.File = await fs.open(temporary, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY);
          try {
            if (await fs.write(file.fd, bytes) !== bytes.byteLength) {
              throw new PrivateRecordFailure('Incomplete private record write');
            }
            await fs.fsync(file.fd);
          } finally {
            await fs.close(file);
          }
          // Same-filesystem rename publishes the complete record at once.
          await fs.rename(temporary, this.path);
          mutated = true;
        } finally {
          // Only remove this attempt's unique temporary directory, never
          // old pending data, the final record, or another writer's lock.
          await fs.rmdir(staging);
        }
        await this.syncDirectory();
      });
    } catch (_) {
      throw new PrivateRecordFailure('Cannot publish private record; save not confirmed', mutated);
    }
  }

  private async requireCurrent(expected: ArrayBuffer): Promise<void> {
    const current: ArrayBuffer | null = await this.read();
    if (current === null || !equalRecordBytes(current, expected)) {
      throw new PrivateRecordFailure('Private record no longer matches expected bytes');
    }
  }

  private async withWriter(operation: () => Promise<void>): Promise<void> {
    try {
      const parent: fs.Stat = await fs.lstat(this.directory);
      if (!parent.isDirectory()) throw new PrivateRecordFailure('Private record directory unavailable');
      const lock: fs.File = await fs.open(this.path + '.lock',
        fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.NOFOLLOW | fs.OpenMode.NONBLOCK);
      try {
        if (!(await fs.stat(lock.fd)).isFile()) throw new PrivateRecordFailure('Invalid private record lock');
        lock.tryLock(true);
        await operation();
      } finally {
        // Closing releases the kernel flock, including on failure.
        await fs.close(lock);
      }
    } catch (_) {
      throw new PrivateRecordFailure('Private record writer operation failed');
    }
  }

  private async syncDirectory(): Promise<void> {
    try {
      const directory: fs.File = await fs.open(this.directory,
        fs.OpenMode.READ_ONLY | fs.OpenMode.DIR | fs.OpenMode.NOFOLLOW);
      try {
        await fs.fsync(directory.fd);
      } finally {
        await fs.close(directory);
      }
    } catch (_) {
      throw new PrivateRecordFailure('Private record directory sync not confirmed');
    }
  }
}
