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

export class PrivateRecordFailure extends Error {
  readonly code: string = 'STORAGE_FAILED';

  constructor(message: string) {
    super(message);
  }
}

// Internal, schema-neutral private-file mechanism. The future saved-record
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

  // Successful completion requires full write, fsync, close, rename and parent
  // directory sync. A failure after rename may leave a complete record; the
  // caller must report failure, not delete it or retry as a fresh start.
  private async publish(value: ArrayBuffer, expected: ArrayBuffer | null): Promise<void> {
    try {
      if (value.byteLength === 0 || value.byteLength > this.maximumBytes ||
        (expected !== null && expected.byteLength > this.maximumBytes)) {
        throw new PrivateRecordFailure('Invalid private record byte length');
      }
      // Copy before the first await so mutable caller buffers cannot alter
      // the content after the operation was admitted to this mechanism.
      const bytes: ArrayBuffer = value.slice(0);
      const previous: ArrayBuffer | null = expected === null ? null : expected.slice(0);
      const parent: fs.Stat = await fs.lstat(this.directory);
      if (!parent.isDirectory()) throw new PrivateRecordFailure('Private record directory unavailable');
      const lock: fs.File = await fs.open(this.path + '.lock',
        fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.NOFOLLOW | fs.OpenMode.NONBLOCK);
      try {
        if (!(await fs.stat(lock.fd)).isFile()) throw new PrivateRecordFailure('Invalid private record lock');
        lock.tryLock(true);
        if (previous === null) {
          if (await this.exists()) throw new PrivateRecordFailure('Private record already exists');
        } else {
          // Use the same bounded, byte-preserving read and file checks as
          // restore. All cooperating writers share this lock.
          const current: ArrayBuffer | null = await this.read();
          if (current === null || current.byteLength !== previous.byteLength) {
            throw new PrivateRecordFailure('Private record no longer matches expected bytes');
          }
          const actualBytes: Uint8Array = new Uint8Array(current);
          const expectedBytes: Uint8Array = new Uint8Array(previous);
          for (let i: number = 0; i < actualBytes.length; i++) {
            if (actualBytes[i] !== expectedBytes[i]) {
              throw new PrivateRecordFailure('Private record no longer matches expected bytes');
            }
          }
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
          // The lock keeps the destination precondition valid through rename.
          await fs.rename(temporary, this.path);
        } finally {
          // Only remove this attempt's unique temporary directory, never
          // old pending data, the final record, or another writer's lock.
          await fs.rmdir(staging);
        }
        const directory: fs.File = await fs.open(this.directory, fs.OpenMode.READ_ONLY | fs.OpenMode.DIR | fs.OpenMode.NOFOLLOW);
        try {
          await fs.fsync(directory.fd);
        } finally {
          await fs.close(directory);
        }
      } finally {
        // Closing releases the kernel flock, including on a failed write.
        await fs.close(lock);
      }
    } catch (_) {
      throw new PrivateRecordFailure('Cannot publish private record; save not confirmed');
    }
  }
}
