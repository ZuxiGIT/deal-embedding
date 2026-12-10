'use strict';
// Host-only test of the actual library ETS implementation, with OHOS file APIs
// mapped onto temporary POSIX files. No checkpoint/authority codec is mocked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { deal, embedding } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));
const filename = path.join(embedding, 'ohos/embedding/src/main/ets/PrivateRecordFile.ets');
const implementation = vm.compileFunction(transpileSource(fs.readFileSync(filename, 'utf8'), filename),
  ['require', 'module', 'exports']);
const bytes = value => Uint8Array.from(value).buffer;
const original = new TextEncoder().encode('Exact source bytes: \u0000汉字\r\n🚀\n').buffer;
const unsupported = bytes([0xff, 0xfe, 0, 0x7b]);
const failed = error => error.code === 'STORAGE_FAILED';

function fixture(t, bound = 1024) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'embedding-private-record-'));
  const destination = path.join(directory, 'deal-embedding-example.record');
  const handles = new Map();
  const events = [];
  let fault = ''; let shortWrite = false; let shortRead = false;
  t.after(() => {
    try { assert.equal(handles.size, 0, 'all open descriptors must close'); }
    finally {
      for (const fd of handles.keys()) fs.closeSync(fd);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  function step(operation) {
    events.push(operation);
    if (operation === fault) throw Error('Injected filesystem failure: ' + operation);
  }
  // Only external file primitives are substituted. Real filesystem behavior,
  // including an exclusive kernel flock on the opened file description.
  const OpenMode = { READ_ONLY: fs.constants.O_RDONLY, WRITE_ONLY: fs.constants.O_WRONLY,
    READ_WRITE: fs.constants.O_RDWR, CREATE: fs.constants.O_CREAT, NOFOLLOW: fs.constants.O_NOFOLLOW,
    NONBLOCK: fs.constants.O_NONBLOCK, DIR: fs.constants.O_DIRECTORY };
  const api = {
    OpenMode,
    async lstat(file) {
      step(file === directory ? 'directory-stat' : 'record-stat');
      try { return fs.lstatSync(file); }
      catch (error) { if (error.code === 'ENOENT') error.code = 13900002; throw error; }
    },
    async open(file, mode) {
      const kind = file === directory ? 'directory' : file === destination ? 'read' :
        file === destination + '.lock' ? 'lock' : 'write';
      step('open-' + kind);
      const fd = fs.openSync(file, mode, 0o600);
      handles.set(fd, kind);
      return { fd, tryLock(exclusive) {
        step('lock'); assert.equal(exclusive, true);
        const result = spawnSync('flock', ['-n', '-x', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
        if (result.status !== 0) throw Error('Lock unavailable');
      } };
    },
    async stat(fd) { step('stat-' + handles.get(fd)); return fs.fstatSync(fd); },
    async read(fd, buffer) {
      step('read'); return fs.readSync(fd, new Uint8Array(buffer), 0, shortRead ? 1 : buffer.byteLength, null);
    },
    async write(fd, buffer) {
      step('write'); return fs.writeSync(fd, new Uint8Array(buffer), 0, shortWrite ? 1 : buffer.byteLength, null);
    },
    async fsync(fd) { step('sync-' + handles.get(fd)); fs.fsyncSync(fd); },
    async close(file) {
      const kind = handles.get(file.fd);
      fs.closeSync(file.fd); handles.delete(file.fd); step('close-' + kind);
    },
    async mkdtemp(prefix) { step('stage'); return fs.mkdtempSync(prefix.replace(/XXXXXX$/, '')); },
    async rename(from, to) { step('rename'); fs.renameSync(from, to); },
    async rmdir(file) { step('cleanup'); fs.rmSync(file, { recursive: true }); },
  };
  const mod = { exports: {} };
  implementation(name => {
    assert.equal(name, '@ohos.file.fs'); return { default: api };
  }, mod, mod.exports);
  const { PrivateRecordFile } = mod.exports;
  return { directory, destination, events, make: () => new PrivateRecordFile(directory, 'example', bound),
    fault: name => { fault = name; }, shortWrite: () => { shortWrite = true; }, shortRead: () => { shortRead = true; } };
}

test('fresh read has no side effects; persist only after an explicit create; reopen exact bytes', async t => {
  const f = fixture(t);
  assert.equal(await f.make().read(), null);
  assert.deepEqual(fs.readdirSync(f.directory), []);
  const input = original.slice(0);
  const writing = f.make().create(input);
  new Uint8Array(input).fill(0);
  await writing;
  assert.deepEqual(await f.make().read(), original);
  const sequence = ['write', 'sync-write', 'close-write', 'rename', 'cleanup', 'sync-directory', 'close-directory', 'close-lock'];
  let last = -1;
  for (const step of sequence) {
    const next = f.events.indexOf(step);
    assert.ok(next > last, step); last = next;
  }
  assert.deepEqual(fs.readdirSync(f.directory).sort(), [path.basename(f.destination), path.basename(f.destination) + '.lock']);
});

for (const [name, value] of [['valid', original], ['unsupported', unsupported], ['empty', bytes([])]]) {
  test('existing ' + name + ' record is never rewritten, including on same-byte retry', async t => {
    const f = fixture(t);
    fs.writeFileSync(f.destination, new Uint8Array(value));
    assert.deepEqual(await f.make().read(), value);
    await assert.rejects(f.make().create(original), failed);
    assert.deepEqual(fs.readFileSync(f.destination), Buffer.from(value));
    assert.ok(!f.events.includes('write'));
  });
}

test('strict byte bounds on read and create preserve prior records', async t => {
  const f = fixture(t, 4);
  await assert.rejects(f.make().create(original), failed);
  await assert.rejects(f.make().create(bytes([])), failed);
  assert.deepEqual(fs.readdirSync(f.directory), []);
  await f.make().create(unsupported);
  assert.deepEqual(await f.make().read(), unsupported);
  fs.writeFileSync(f.destination, new Uint8Array(original));
  await assert.rejects(f.make().read(), failed);
  await assert.rejects(f.make().create(unsupported), failed);
  assert.deepEqual(fs.readFileSync(f.destination), Buffer.from(original));
});

for (const operation of ['directory-stat', 'record-stat', 'open-lock', 'lock', 'stage', 'open-write', 'write', 'sync-write', 'close-write', 'rename']) {
  test('failure before publication at ' + operation + ' rejects and permits a later explicit attempt', async t => {
    const f = fixture(t);
    f.fault(operation);
    await assert.rejects(f.make().create(original), failed);
    assert.equal(fs.existsSync(f.destination), false);
    f.fault('');
    assert.equal(await f.make().read(), null);
    await f.make().create(original);
    assert.deepEqual(await f.make().read(), original);
  });
}

for (const operation of ['cleanup', 'open-directory', 'sync-directory', 'close-directory', 'close-lock']) {
  test('failure after publication at ' + operation + ' never confirms or removes record', async t => {
    const f = fixture(t);
    f.fault(operation);
    await assert.rejects(f.make().create(original), failed);
    f.fault('');
    assert.deepEqual(await f.make().read(), original);
    await assert.rejects(f.make().create(unsupported), failed);
    assert.deepEqual(await f.make().read(), original);
  });
}

test('partial write rejects and leaves no destination; partial read never returns truncated bytes', async t => {
  const f = fixture(t);
  f.shortWrite(); await assert.rejects(f.make().create(original), failed);
  assert.equal(await f.make().read(), null);
  fs.writeFileSync(f.destination, new Uint8Array(original));
  f.shortRead(); await assert.rejects(f.make().read(), failed);
  assert.deepEqual(fs.readFileSync(f.destination), Buffer.from(original));
});

test('read I/O errors, missing private directory and nonregular entries fail rather than start fresh', async t => {
  const f = fixture(t);
  f.fault('record-stat'); await assert.rejects(f.make().read(), failed);
  f.fault(''); fs.mkdirSync(f.destination);
  await assert.rejects(f.make().read(), failed);
  await assert.rejects(f.make().create(original), failed);
  assert.equal(fs.statSync(f.destination).isDirectory(), true);
  fs.rmdirSync(f.destination);
  fs.rmSync(f.directory, { recursive: true });
  await assert.rejects(f.make().read(), failed);
  await assert.rejects(f.make().create(original), failed);
});

test('dangling symlink is existing data, not absence; no following or replacing it', async t => {
  const f = fixture(t);
  const target = path.join(f.directory, 'unavailable');
  fs.symlinkSync(target, f.destination);
  await assert.rejects(f.make().read(), failed);
  await assert.rejects(f.make().create(original), failed);
  assert.equal(fs.readlinkSync(f.destination), target);
  assert.equal(fs.existsSync(target), false);
});

test('two concurrent cooperating writers have exactly one successful publication', async t => {
  const f = fixture(t);
  const values = [original, unsupported];
  const results = await Promise.allSettled(values.map(value => f.make().create(value)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const winner = results.findIndex(result => result.status === 'fulfilled');
  assert.ok(failed(results[1 - winner].reason));
  assert.deepEqual(await f.make().read(), values[winner]);
});

test('replace publishes complete copied bytes durably and supports a later explicit update', async t => {
  const f = fixture(t);
  await f.make().create(original);
  const expected = await f.make().read();
  const replacement = bytes([1, 2, 3, 4]);
  const input = replacement.slice(0);
  f.events.length = 0;
  const writing = f.make().replace(expected, input);
  new Uint8Array(expected).fill(0);
  new Uint8Array(input).fill(0);
  await writing;
  const sequence = ['lock', 'read', 'close-read', 'write', 'sync-write', 'close-write', 'rename', 'cleanup', 'sync-directory', 'close-directory', 'close-lock'];
  let last = -1;
  for (const step of sequence) {
    const next = f.events.indexOf(step);
    assert.ok(next > last, step); last = next;
  }
  assert.deepEqual(await f.make().read(), replacement);
  await assert.rejects(f.make().create(original), failed);
  await f.make().replace(replacement, original);
  assert.deepEqual(await f.make().read(), original);
  assert.deepEqual(fs.readdirSync(f.directory).sort(), [path.basename(f.destination), path.basename(f.destination) + '.lock']);
});

test('replace refuses missing or changed records without publishing', async t => {
  const f = fixture(t);
  const first = bytes([1, 2, 3]);
  const second = bytes([1, 2, 4]);
  await assert.rejects(f.make().replace(first, second), failed);
  assert.equal(await f.make().read(), null);
  assert.ok(!f.events.includes('stage'));
  await f.make().create(first);
  await f.make().replace(first, second);
  f.events.length = 0;
  await assert.rejects(f.make().replace(first, original), failed);
  assert.deepEqual(await f.make().read(), second);
  assert.ok(!f.events.includes('stage'));
});

test('replace preserves record on invalid byte bounds and incomplete reads or writes', async t => {
  const f = fixture(t, 4);
  const first = bytes([1, 2, 3, 4]);
  const second = bytes([5, 6, 7]);
  await f.make().create(first);
  await assert.rejects(f.make().replace(first, original), failed);
  await assert.rejects(f.make().replace(first, bytes([])), failed);
  await assert.rejects(f.make().replace(original, second), failed);
  f.shortWrite();
  await assert.rejects(f.make().replace(first, second), failed);
  assert.deepEqual(await f.make().read(), first);
  f.shortRead();
  await assert.rejects(f.make().replace(first, second), failed);
  assert.deepEqual(fs.readFileSync(f.destination), Buffer.from(first));
});

for (const operation of ['open-read', 'read', 'close-read', 'write', 'sync-write', 'rename']) {
  test('replace failure before publication at ' + operation + ' preserves previous bytes', async t => {
    const f = fixture(t);
    await f.make().create(original);
    const replacement = bytes([1, 2, 3]);
    f.fault(operation);
    await assert.rejects(f.make().replace(original, replacement), failed);
    f.fault('');
    assert.deepEqual(await f.make().read(), original);
    await f.make().replace(original, replacement);
    assert.deepEqual(await f.make().read(), replacement);
  });
}

for (const operation of ['sync-directory', 'close-lock']) {
  test('replace failure after publication at ' + operation + ' does not confirm or delete the record', async t => {
    const f = fixture(t);
    await f.make().create(original);
    const replacement = bytes([1, 2, 3]);
    f.fault(operation);
    await assert.rejects(f.make().replace(original, replacement), failed);
    f.fault('');
    assert.deepEqual(await f.make().read(), replacement);
    await assert.rejects(f.make().replace(original, replacement), failed);
    await assert.rejects(f.make().create(original), failed);
    assert.deepEqual(await f.make().read(), replacement);
  });
}

test('replace from two cooperating writers with the same previous bytes confirms only one update', async t => {
  const f = fixture(t);
  await f.make().create(original);
  const values = [bytes([1, 2, 3]), bytes([4, 5, 6])];
  const results = await Promise.allSettled(values.map(value => f.make().replace(original, value)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const winner = results.findIndex(result => result.status === 'fulfilled');
  assert.ok(failed(results[1 - winner].reason));
  assert.deepEqual(await f.make().read(), values[winner]);
});

test('orphan staging is retained, never adopted as a saved record or deleted by another attempt', async t => {
  const f = fixture(t);
  const orphan = fs.mkdtempSync(f.destination + '.pending-');
  const orphanFile = path.join(orphan, 'record');
  fs.writeFileSync(orphanFile, Buffer.from(unsupported));
  assert.equal(await f.make().read(), null);
  await f.make().create(original);
  assert.deepEqual(await f.make().read(), original);
  assert.deepEqual(fs.readFileSync(orphanFile), Buffer.from(unsupported));
});
