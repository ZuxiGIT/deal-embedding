'use strict';
// Host-only test of the actual internal PrivateWorkspaceFile composition over
// the real SavedWorkspaceCodec, SavedRecordCodec and PrivateRecordFile, with
// OHOS file/util APIs mapped onto temporary POSIX files. No codec is mocked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { deal, embedding } = require('../../tools/ohos/compiler.cjs');
const { transpileSource } = require(path.join(deal, 'arkts/host-loader.cjs'));

const ets = path.join(embedding, 'ohos/embedding/src/main/ets');

function loadFile(file, platform, cache) {
  if (cache.has(file)) return cache.get(file);
  const mod = { exports: {} };
  cache.set(file, mod.exports);
  const localRequire = name => {
    if (name === '@ohos.file.fs') return { default: platform.fs };
    if (name === '@ohos.util') return { default: platform.util };
    if (name === '@ohos.base') return {};
    if (name.startsWith('./')) return loadFile(path.resolve(path.dirname(file), name) + '.ets', platform, cache);
    throw new Error('Unexpected module ' + name);
  };
  vm.compileFunction(transpileSource(fs.readFileSync(file, 'utf8'), file),
    ['require', 'module', 'exports'])(localRequire, mod, mod.exports);
  cache.set(file, mod.exports);
  return mod.exports;
}

const storedFailure = error => error.code === 'STORAGE_FAILED';
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function fixture(t, maximumBytes = 8192, maximumUnits = 65536) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'embedding-private-workspace-'));
  const destination = path.join(directory, 'deal-embedding-example.record');
  const handles = new Map();
  const events = [];
  const listing = {};
  const faults = {};
  t.after(() => {
    try {
      assert.equal(handles.size, 0, 'all open descriptors must close');
    } finally {
      for (const fd of handles.keys()) fs.closeSync(fd);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  const OpenMode = {
    READ_ONLY: fs.constants.O_RDONLY, WRITE_ONLY: fs.constants.O_WRONLY,
    READ_WRITE: fs.constants.O_RDWR, CREATE: fs.constants.O_CREAT, NOFOLLOW: fs.constants.O_NOFOLLOW,
    NONBLOCK: fs.constants.O_NONBLOCK, DIR: fs.constants.O_DIRECTORY,
  };
  // Only external platform primitives are substituted. Real filesystem
  // behavior, including an exclusive kernel flock, still runs.
  const api = {
    OpenMode,
    async listFile(dir, options) {
      assert.equal(dir, directory);
      assert.equal(options.recursion, false);
      assert.deepEqual(options.filter, { displayName: ['deal-embedding-*.record'] });
      assert.ok(Number.isSafeInteger(options.listNum) && options.listNum > 0);
      listing.listNum = options.listNum;
      events.push('list');
      if (listing.error) throw listing.error;
      const names = fs.readdirSync(dir).filter(name => name.startsWith('deal-embedding-') &&
        name.endsWith('.record')).slice(0, options.listNum);
      if (listing.afterList) listing.afterList();
      return names;
    },
    async lstat(file) {
      try {
        return fs.lstatSync(file);
      } catch (error) {
        if (error.code === 'ENOENT') error.code = 13900002;
        throw error;
      }
    },
    async open(file, mode) {
      const kind = file === directory ? 'directory' : file.endsWith('.record') ? 'read' :
        file.endsWith('.lock') ? 'lock' : 'write';
      const fd = fs.openSync(file, mode, 0o600);
      handles.set(fd, kind);
      return {
        fd,
        tryLock(exclusive) {
          events.push('lock');
          assert.equal(exclusive, true);
          const result = spawnSync('flock', ['-n', '-x', '3'],
            { stdio: ['ignore', 'ignore', 'pipe', fd] });
          if (result.status !== 0) throw Error('Lock unavailable');
        },
      };
    },
    async stat(fd) {
      return fs.fstatSync(fd);
    },
    async read(fd, buffer) {
      events.push('read');
      return fs.readSync(fd, new Uint8Array(buffer), 0, buffer.byteLength, null);
    },
    async write(fd, buffer) {
      events.push('write');
      return fs.writeSync(fd, new Uint8Array(buffer), 0, buffer.byteLength, null);
    },
    async fsync(fd) {
      events.push('sync');
      if (handles.get(fd) === 'directory' && faults.directorySync) throw Error('Directory sync failed');
      fs.fsyncSync(fd);
    },
    async close(file) {
      const kind = handles.get(file.fd);
      fs.closeSync(file.fd);
      handles.delete(file.fd);
      events.push('close-' + kind);
    },
    async mkdtemp(prefix) {
      events.push('stage');
      return fs.mkdtempSync(prefix.replace(/XXXXXX$/, ''));
    },
    async rename(from, to) {
      events.push('rename');
      fs.renameSync(from, to);
    },
    async unlink(file) {
      events.push('unlink');
      if (faults.unlink) throw Error('Unlink failed');
      fs.unlinkSync(file);
    },
    async rmdir(file) {
      events.push('cleanup');
      if (faults.cleanup) throw Error('Staging cleanup failed');
      fs.rmSync(file, { recursive: true });
    },
  };
  const util = {
    TextEncoder: class {
      encodeInto(text) {
        return new TextEncoder().encode(text);
      }
    },
    TextDecoder: {
      create(encoding, options) {
        const decoder = new TextDecoder(encoding, options);
        return {
          decodeToString(bytes) {
            return decoder.decode(new Uint8Array(bytes));
          }
        };
      }
    },
  };
  const cache = new Map();
  const platform = { fs: api, util };
  const recordModule = loadFile(path.join(ets, 'SavedRecord.ets'), platform, cache);
  const workspaceModule = loadFile(path.join(ets, 'SavedWorkspace.ets'), platform, cache);
  const privateModule = loadFile(path.join(ets, 'PrivateWorkspaceFile.ets'), platform, cache);
  const registryModule = loadFile(path.join(ets, 'PrivateWorkspaceRegistry.ets'), platform, cache);
  const recordCodec = new recordModule.SavedRecordCodec(65536);
  const codec = new workspaceModule.SavedWorkspaceCodec(maximumUnits, recordCodec);
  return {
    directory, destination, events, listing, faults, recordCodec, codec, modules: {
      ...recordModule, ...workspaceModule, ...privateModule,
    },
    make(bound = maximumBytes, units = maximumUnits, name = 'example') {
      return new privateModule.PrivateWorkspaceFile(directory, name, bound, units, recordCodec);
    },
    list(count = 20, bound = maximumBytes, units = maximumUnits, dir = directory) {
      return privateModule.PrivateWorkspaceFile.listLocations(dir, count, bound, units, recordCodec);
    },
    open(count = 20, bound = maximumBytes, units = maximumUnits) {
      return registryModule.PrivateWorkspaceRegistry.open(directory, count, bound, units, recordCodec);
    },
    file(name) {
      return path.join(directory, 'deal-embedding-' + name + '.record');
    },
  };
}

function savedRecord(modules, withRequest = true) {
  const identity = new modules.SavedIdentity('2', 'a1b2', ['2'], ['a1b2'], 'contracts-7');
  if (!withRequest) return new modules.SavedRecord(null, identity);
  const request = new modules.SavedRequest('Record the value',
    'Record the value the operator entered\n"é" 🚀',
    '{"kind":"record","fields":[{"name":"amount","type":{"kind":"number"},"optional":false}]}',
    '{ "amount":3.5,"note":"measured \\u00e9 \\ud83d\\ude00 \\ud800 end" }\r\n');
  return new modules.SavedRecord(request, identity);
}

function makeWorkspace(f, overrides = {}) {
  const modules = f.modules;
  return new modules.SavedWorkspace(
    has(overrides, 'id') ? overrides.id : 'workspace-1',
    has(overrides, 'title') ? overrides.title : 'Saved workspace',
    has(overrides, 'origin') ? overrides.origin : modules.WORKSPACE_ORIGIN_AI_SOURCE,
    has(overrides, 'attempts') ? overrides.attempts : 3,
    has(overrides, 'target') ? overrides.target : 'screen',
    has(overrides, 'source') ? overrides.source :
      new modules.SavedSource('deal\r\n\u0000é🚀\ud800', 'ui\t\n\udfff'),
    has(overrides, 'record') ? overrides.record : savedRecord(modules),
    has(overrides, 'checkpoint') ? overrides.checkpoint :
      'opaque checkpoint \u0000\r\n{"schemaDigest":"not decoded"}🚀');
}

function withoutCheckpoint(workspace) {
  return {
    id: workspace.id, title: workspace.title, origin: workspace.origin,
    attempts: workspace.attempts, target: workspace.target, source: workspace.source,
    record: workspace.record,
  };
}

function diskBytes(f) {
  return new Uint8Array(fs.readFileSync(f.destination));
}

test('ordinary create/reopen returns every field and the exact file bytes', async t => {
  const f = fixture(t);
  const workspace = makeWorkspace(f);
  const store = f.make();
  assert.equal(await store.read(), null);
  await store.create(workspace);
  const first = await store.read();
  assert.notEqual(first, null);
  assert.deepEqual(first.workspace, workspace);
  assert.equal(first.workspace.source.deal, workspace.source.deal);
  assert.equal(first.workspace.source.ui, workspace.source.ui);
  assert.equal(first.workspace.checkpoint, workspace.checkpoint);
  assert.equal(first.workspace.record.incompatibility(
    new f.modules.SavedIdentity('2', 'a1b2', ['2'], ['a1b2'], 'contracts-7')), null);
  assert.deepEqual(new Uint8Array(first.bytes), diskBytes(f));
  assert.equal(f.events.filter(event => event === 'write').length, 1);
  assert.equal(f.events.filter(event => event === 'rename').length, 1);
  assert.deepEqual(fs.readdirSync(f.directory).sort(),
    [path.basename(f.destination), path.basename(f.destination) + '.lock']);

  // A new composition instance over the same private location reopens the
  // same complete record: restart does not depend on in-memory state.
  const reopened = await f.make().read();
  assert.deepEqual(reopened.workspace, workspace);
  assert.deepEqual(new Uint8Array(reopened.bytes), new Uint8Array(first.bytes));
  assert.equal(reopened.workspace.attempts, 3);
  assert.equal(reopened.workspace.target, 'screen');
});

test('replace requires the exact previous bytes and publishes one whole record', async t => {
  const f = fixture(t);
  const firstWorkspace = makeWorkspace(f, { checkpoint: 'first' });
  const secondWorkspace = makeWorkspace(f, { id: 'workspace-2', title: 'Second', checkpoint: 'second' });
  const store = f.make();
  await store.create(firstWorkspace);
  const first = await store.read();
  f.events.length = 0;
  await store.replace(first.bytes, secondWorkspace);
  assert.equal(f.events.filter(event => event === 'write').length, 1);
  assert.equal(f.events.filter(event => event === 'rename').length, 1);
  const second = await store.read();
  assert.deepEqual(second.workspace, secondWorkspace);
  assert.deepEqual(new Uint8Array(second.bytes), diskBytes(f));

  // A stale precondition, including the same old bytes after a successful
  // replacement, publishes nothing and preserves the current record.
  await assert.rejects(store.replace(first.bytes, firstWorkspace), storedFailure);
  assert.deepEqual((await store.read()).workspace, secondWorkspace);
  await assert.rejects(store.create(firstWorkspace), storedFailure);
  assert.deepEqual((await store.read()).workspace, secondWorkspace);
});

test('ordinary checkpoint update keeps unchanged fields and preserves an unavailable checkpoint', async t => {
  const f = fixture(t);
  const original = makeWorkspace(f, { checkpoint: 'first' });
  const store = f.make();
  await store.create(original);
  const first = await store.read();
  const before = JSON.parse(Buffer.from(first.bytes).toString('utf8'));
  f.events.length = 0;
  await store.checkpoint(first.bytes, 'second');
  assert.equal(f.events.filter(event => event === 'write').length, 1);
  assert.equal(f.events.filter(event => event === 'rename').length, 1);
  const second = await store.read();
  const after = JSON.parse(Buffer.from(second.bytes).toString('utf8'));
  assert.deepEqual(after.source, before.source);
  assert.deepEqual(after.record, before.record);
  assert.equal(after.id, before.id);
  assert.equal(after.title, before.title);
  assert.equal(after.origin, before.origin);
  assert.equal(after.attempts, before.attempts);
  assert.equal(after.target, before.target);
  assert.equal(after.checkpoint, 'second');
  assert.equal(second.workspace.checkpoint, 'second');
  assert.deepEqual(withoutCheckpoint(second.workspace), withoutCheckpoint(original));

  // No checkpoint was available in this update: keep the existing opaque text
  // instead of clearing it. An empty string is still an explicit update.
  await store.checkpoint(second.bytes, null);
  const third = await store.read();
  assert.equal(third.workspace.checkpoint, 'second');
  assert.deepEqual(withoutCheckpoint(third.workspace), withoutCheckpoint(original));
  await store.checkpoint(third.bytes, '');
  const fourth = await store.read();
  assert.equal(fourth.workspace.checkpoint, '');
  assert.deepEqual(withoutCheckpoint(fourth.workspace), withoutCheckpoint(original));
});

test('absence is null; existing unreadable data rejects and stays byte-identical', async t => {
  const f = fixture(t);
  const store = f.make();
  assert.equal(await store.read(), null);

  const garbage = Buffer.from('not a saved workspace', 'utf8');
  fs.writeFileSync(f.destination, garbage);
  await assert.rejects(store.read(), error => error instanceof f.modules.SavedWorkspaceFailure);
  assert.deepEqual(fs.readFileSync(f.destination), garbage);

  fs.writeFileSync(f.destination, Buffer.alloc(0));
  await assert.rejects(store.read(), error => error instanceof f.modules.SavedWorkspaceFailure);
  assert.equal(fs.statSync(f.destination).size, 0);

  // Invalid UTF-8 cannot carry the exact source pair and is not silently
  // replaced during decoding.
  const invalidUtf8 = Buffer.from([0xff, 0xfe, 0x00, 0x7b]);
  fs.writeFileSync(f.destination, invalidUtf8);
  await assert.rejects(store.read(), error => error instanceof f.modules.SavedWorkspaceFailure);
  assert.deepEqual(fs.readFileSync(f.destination), invalidUtf8);

  // A well-formed workspace with an unreadable checkpoint or an unreadable
  // nested record is data, not absence: it is reported and preserved.
  fs.rmSync(f.destination);
  await store.create(makeWorkspace(f));
  const wire = JSON.parse(fs.readFileSync(f.destination, 'utf8'));
  const original = Buffer.from(fs.readFileSync(f.destination));
  wire.checkpoint = 42;
  fs.writeFileSync(f.destination, JSON.stringify(wire));
  const unreadableCheckpoint = Buffer.from(fs.readFileSync(f.destination));
  await assert.rejects(store.read(), error => error instanceof f.modules.SavedWorkspaceFailure);
  assert.deepEqual(fs.readFileSync(f.destination), unreadableCheckpoint);

  wire.checkpoint = null;
  wire.record = { version: 9 };
  fs.writeFileSync(f.destination, JSON.stringify(wire));
  await assert.rejects(store.read(), error => error instanceof f.modules.SavedRecordFailure);
  assert.notDeepEqual(fs.readFileSync(f.destination), original);

  // Only removing the record makes it absent again.
  fs.rmSync(f.destination);
  assert.equal(await store.read(), null);
});

test('invalid byte bounds reject create and replace while preserving the prior record', async t => {
  const f = fixture(t, 8);
  const small = f.make();
  await assert.rejects(small.create(makeWorkspace(f)), storedFailure);
  assert.equal(await small.read(), null);

  const large = f.make(8192);
  await large.create(makeWorkspace(f, { checkpoint: 'kept' }));
  const previous = Buffer.from(fs.readFileSync(f.destination));
  const read = await large.read();
  await assert.rejects(small.replace(read.bytes, makeWorkspace(f, { checkpoint: 'next' })), storedFailure);
  assert.deepEqual(fs.readFileSync(f.destination), previous);
  assert.equal((await large.read()).workspace.checkpoint, 'kept');
});

test('historical null/empty target facts survive checkpoint updates but not new writes', async t => {
  const f = fixture(t);
  const store = f.make();
  for (const target of [null, '']) {
    // A new write must name the issued target.
    await assert.rejects(store.create(makeWorkspace(f, { target })),
      error => error instanceof f.modules.SavedWorkspaceFailure);
    assert.equal(await store.read(), null);

    // Simulate a record written by an earlier build, then read and update it.
    const historical = makeWorkspace(f, { target, checkpoint: 'historical' });
    fs.writeFileSync(f.destination, Buffer.from(f.codec.encodeHistorical(historical)));
    const read = await store.read();
    assert.equal(read.workspace.target, target);
    assert.equal(read.workspace.checkpoint, 'historical');
    await store.checkpoint(read.bytes, 'updated');
    const updated = await store.read();
    assert.equal(updated.workspace.target, target);
    assert.equal(updated.workspace.checkpoint, 'updated');
    assert.deepEqual(withoutCheckpoint(updated.workspace), withoutCheckpoint(historical));

    // A complete replacement is a new write, so it cannot keep the historical
    // target; the prior record stays intact.
    await assert.rejects(store.replace(updated.bytes, makeWorkspace(f, { target, checkpoint: 'new' })),
      error => error instanceof f.modules.SavedWorkspaceFailure);
    assert.deepEqual((await store.read()).workspace, updated.workspace);
    fs.rmSync(f.destination);
  }
});

test('checkpoint retains fields decoded from the exact expected bytes, not another workspace', async t => {
  const first = fixture(t);
  const second = fixture(t);
  const a = makeWorkspace(first, {
    id: 'workspace-a', title: 'A', attempts: 2, target: 'screen',
    source: new first.modules.SavedSource('a-deal', 'a-ui'), checkpoint: 'a-first',
  });
  const b = makeWorkspace(second, {
    id: 'workspace-b', title: 'B', attempts: 9, target: 'card',
    source: new second.modules.SavedSource('b-deal', 'b-ui'), checkpoint: 'b-first',
  });
  const storeA = first.make();
  const storeB = second.make();
  await storeA.create(a);
  await storeB.create(b);
  const readA = await storeA.read();
  const readB = await storeB.read();

  // The update accepts only the exact bytes it will present to the private
  // file, so a separately supplied workspace cannot be mixed in.
  await storeA.checkpoint(readA.bytes, 'a-second');
  const updated = await storeA.read();
  assert.equal(updated.workspace.id, 'workspace-a');
  assert.equal(updated.workspace.title, 'A');
  assert.equal(updated.workspace.attempts, 2);
  assert.equal(updated.workspace.target, 'screen');
  assert.equal(updated.workspace.source.deal, 'a-deal');
  assert.equal(updated.workspace.source.ui, 'a-ui');
  assert.equal(updated.workspace.checkpoint, 'a-second');
  assert.deepEqual((await storeB.read()).workspace, b);

  // Another record's exact bytes cannot satisfy A's precondition.
  await assert.rejects(storeA.checkpoint(readB.bytes, 'cross'), storedFailure);
  assert.deepEqual((await storeA.read()).workspace, updated.workspace);
  assert.deepEqual((await storeB.read()).workspace, b);
});

test('writes reject negative, nonintegral and unsafe attempts and preserve the prior record', async t => {
  const f = fixture(t);
  const store = f.make();
  for (const attempts of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(store.create(makeWorkspace(f, { attempts })),
      error => error instanceof f.modules.SavedWorkspaceFailure);
  }
  assert.equal(await store.read(), null);

  await store.create(makeWorkspace(f, { checkpoint: 'kept' }));
  const read = await store.read();
  const previous = Buffer.from(fs.readFileSync(f.destination));
  await assert.rejects(store.replace(read.bytes, makeWorkspace(f, { attempts: -1, checkpoint: 'bad' })),
    error => error instanceof f.modules.SavedWorkspaceFailure);
  assert.deepEqual(fs.readFileSync(f.destination), previous);
  assert.equal((await store.read()).workspace.checkpoint, 'kept');
});

test('cold enumeration returns stored IDs and locators, including historical records', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.list(), []);
  await f.make().create(makeWorkspace(f, { id: 'workspace-new' }));
  const old = JSON.parse(f.codec.encodeHistorical(makeWorkspace(f, { id: 'workspace-old', target: null })));
  delete old.target;
  delete old.record;
  fs.writeFileSync(f.file('historical'), JSON.stringify(old));
  const incompatible = JSON.parse(f.codec.encodeHistorical(makeWorkspace(f, { id: 'workspace-other', target: '' })));
  incompatible.record.version = 99;
  fs.writeFileSync(f.file('incompatible'), JSON.stringify(incompatible));
  fs.mkdirSync(f.destination + '.pending-old');
  fs.writeFileSync(path.join(f.destination + '.pending-old', 'record'), 'unfinished');
  fs.writeFileSync(path.join(f.directory, 'unrelated.record'), 'unrelated');
  fs.writeFileSync(f.file('lock-only') + '.lock', '');
  const before = fs.readdirSync(f.directory);
  const bytes = before.filter(name => fs.statSync(path.join(f.directory, name)).isFile())
    .map(name => [name, fs.readFileSync(path.join(f.directory, name))]);
  f.events.length = 0;
  const locations = await f.list(3);
  assert.deepEqual(locations.map(item => [item.name, item.id]).sort(), [
    ['example', 'workspace-new'], ['historical', 'workspace-old'], ['incompatible', 'workspace-other'],
  ]);
  assert.deepEqual(fs.readdirSync(f.directory), before);
  for (const [name, value] of bytes) assert.deepEqual(fs.readFileSync(path.join(f.directory, name)), value);
  assert.equal(f.events.filter(event => event === 'read').length, 3);
  assert.ok(!f.events.includes('write'));
  await assert.rejects(f.make(8192, 65536, 'historical').read(), error => error instanceof f.modules.SavedWorkspaceFailure);
  await assert.rejects(f.make(8192, 65536, 'incompatible').read(), error => error instanceof f.modules.SavedRecordFailure);
});

test('inventory does not silently collapse separate records with the same stored ID', async t => {
  const f = fixture(t);
  await f.make().create(makeWorkspace(f));
  await f.make(8192, 65536, 'other').create(makeWorkspace(f));
  const locations = await f.list(2);
  assert.deepEqual(locations.map(item => [item.name, item.id]).sort(), [
    ['example', 'workspace-1'], ['other', 'workspace-1'],
  ]);
});

test('overflow and invalid bounds refuse enumeration without partial results', async t => {
  const f = fixture(t);
  for (const count of [0, -1, 1.5, Infinity, 2147483647, 2147483648, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(f.list(count), storedFailure);
  }
  assert.deepEqual(f.events, [], 'invalid bounds must not reach the SDK listing');
  assert.deepEqual(await f.list(2147483646), []);
  assert.equal(f.listing.listNum, 2147483647, 'largest accepted bound leaves room for the extra match');
  await assert.rejects(f.list(2, 0), storedFailure);
  await assert.rejects(f.list(2, 8192, 0), error => error instanceof f.modules.SavedWorkspaceFailure);
  await f.make().create(makeWorkspace(f));
  await f.make(8192, 65536, 'other').create(makeWorkspace(f, { id: 'second' }));
  f.events.length = 0;
  await assert.rejects(f.list(1), storedFailure);
  assert.deepEqual(f.events, ['list']);
  assert.equal((await f.list(2)).length, 2);
  await assert.rejects(f.list(2, 10), storedFailure);
  await assert.rejects(f.list(2, 8192, 10), error => error instanceof f.modules.SavedWorkspaceFailure);
  assert.equal((await f.list(2)).length, 2);
});

test('unreadable identity or directory rejects; existing bytes are preserved', async t => {
  const f = fixture(t);
  await f.make().create(makeWorkspace(f));
  for (const value of [Buffer.alloc(0), Buffer.from('not JSON'), Buffer.from([0xff]),
    Buffer.from('{"version":1}'), Buffer.from('{"version":99,"id":"old"}')]) {
    fs.writeFileSync(f.file('unreadable'), value);
    await assert.rejects(f.list(), error => error instanceof f.modules.SavedWorkspaceFailure);
    assert.deepEqual(fs.readFileSync(f.file('unreadable')), value);
  }
  await assert.rejects(f.list(20, 8192, 65536, path.join(f.directory, 'missing')), storedFailure);
  await assert.rejects(f.list(20, 8192, 65536, f.destination), storedFailure);
  f.listing.error = Object.assign(new Error('listing unavailable'), { code: 13900002 });
  await assert.rejects(f.list(), storedFailure);
  delete f.listing.error;
  fs.rmSync(f.file('unreadable'));
  fs.mkdirSync(f.file('unreadable'));
  await assert.rejects(f.list(), storedFailure);
  assert.ok(fs.statSync(f.file('unreadable')).isDirectory());
  fs.rmSync(f.file('unreadable'), { recursive: true });
  const invalidName = f.file('old workspace');
  fs.writeFileSync(invalidName, 'preserved');
  await assert.rejects(f.list(), storedFailure);
  assert.equal(fs.readFileSync(invalidName, 'utf8'), 'preserved');
});

test('a listed record disappearing before read is not an empty inventory', async t => {
  const f = fixture(t);
  await f.make().create(makeWorkspace(f));
  f.listing.afterList = () => fs.rmSync(f.destination);
  await assert.rejects(f.list(), storedFailure);
  delete f.listing.afterList;
  assert.deepEqual(await f.list(), []);
});

test('registry builds the exact sorted controller inventory without admitting incompatible records', async t => {
  const f = fixture(t);
  assert.deepEqual((await f.open()).saved, []);
  const original = makeWorkspace(f, { id: 'stored-id', title: 'A generated source' });
  await f.make().create(original);
  const historical = JSON.parse(f.codec.encodeHistorical(makeWorkspace(f, {
    id: 'id/independent-of-locator', title: 'B historical', origin: 'SAVED_SOURCE', target: null,
  })));
  delete historical.record;
  historical.checkpoint = 42; // source/metadata are still readable
  fs.writeFileSync(f.file('safe-locator'), JSON.stringify(historical));
  const catalogue = makeWorkspace(f, { id: 'catalogue-id', title: 'C catalogue', origin: 'CATALOGUE' });
  await f.make(8192, 65536, 'catalogue').create(catalogue);

  const { registry, saved } = await f.open(3);
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), [
    { experience: { id: original.id, title: original.title, origin: 'generated', attempts: original.attempts },
      source: { deal: original.source.deal, dealui: original.source.ui } },
    { experience: { id: historical.id, title: historical.title, origin: 'supplied', attempts: historical.attempts },
      source: { deal: historical.source.deal, dealui: historical.source.ui } },
    { experience: { id: catalogue.id, title: catalogue.title, origin: 'catalogue', attempts: catalogue.attempts },
      source: { deal: catalogue.source.deal, dealui: catalogue.source.ui } },
  ]);
  assert.deepEqual(await registry.read(original.id), original);
  await assert.rejects(registry.read(historical.id), e => e.code === 'INCOMPATIBLE_SOURCE');
  await assert.rejects(registry.read('safe-locator'), storedFailure);
  await registry.forget(historical.id);
  assert.equal(fs.existsSync(f.file('safe-locator')), false);
  assert.equal(fs.existsSync(f.file('safe-locator') + '.lock'), true);
  assert.deepEqual((await f.open()).saved.map(item => item.experience.id), [original.id, catalogue.id]);
});

test('registry rejects incomplete bootstrap; duplicate IDs and unreadable source preserve the records', async t => {
  const f = fixture(t);
  const original = makeWorkspace(f);
  await f.make().create(original);
  await f.make(8192, 65536, 'duplicate').create(original);
  await assert.rejects(f.open(), storedFailure);
  await assert.rejects(f.open(1), storedFailure);
  const invalid = JSON.parse(f.codec.encode(makeWorkspace(f, { id: 'unreadable' })));
  delete invalid.source.ui;
  const bytes = JSON.stringify(invalid);
  fs.writeFileSync(f.file('duplicate'), bytes);
  await assert.rejects(f.open(), e => e.code === 'INCOMPATIBLE_SOURCE');
  assert.equal(fs.readFileSync(f.file('duplicate'), 'utf8'), bytes);
  assert.deepEqual((await f.make().read()).workspace, original);
});

test('supplied first persist and checkpoint writes serialize with forget; nothing writes afterward', async t => {
  const f = fixture(t);
  const { registry } = await f.open(1);
  const record = savedRecord(f.modules, false);
  const invalid = makeWorkspace(f, { origin: 'SAVED_SOURCE', target: null, record });
  await assert.rejects(registry.create('example', invalid), e => e.code === 'INCOMPATIBLE_SOURCE');
  assert.equal(fs.existsSync(f.destination), false);
  const supplied = makeWorkspace(f, { origin: 'SAVED_SOURCE', target: 'chat', record, checkpoint: null });
  const create = registry.create('example', supplied);
  const first = registry.checkpoint(supplied.id, 'first');
  const second = registry.checkpoint(supplied.id, 'final\r\n\ud800');
  await Promise.all([create, first, second]);
  await assert.rejects(registry.create('other', makeWorkspace(f, { id: 'another-id' })), storedFailure);
  const reopened = await f.open(1);
  assert.equal(reopened.saved[0].experience.origin, 'supplied');
  const restored = await reopened.registry.read(supplied.id);
  assert.deepEqual(withoutCheckpoint(restored), withoutCheckpoint(supplied));
  assert.equal(restored.checkpoint, 'final\r\n\ud800');

  f.events.length = 0;
  const queued = registry.checkpoint(supplied.id, 'flush before close');
  const forgotten = registry.forget(supplied.id);
  const late = assert.rejects(registry.checkpoint(supplied.id, 'late'), storedFailure);
  const recreate = assert.rejects(registry.create('other', supplied), storedFailure);
  await Promise.all([queued, forgotten, late, recreate]);
  assert.equal(f.events.filter(event => event === 'write').length, 1);
  assert.ok(f.events.indexOf('rename') < f.events.indexOf('unlink'));
  assert.deepEqual(f.events.slice(f.events.indexOf('unlink')), ['unlink', 'sync', 'close-directory', 'close-lock']);
  assert.deepEqual((await f.open()).saved, []);
});

test('registry does not adopt a newer cooperating write as its checkpoint or forget precondition', async t => {
  const f = fixture(t);
  await f.make().create(makeWorkspace(f));
  const { registry } = await f.open();
  const writer = f.make();
  const read = await writer.read();
  await writer.checkpoint(read.bytes, 'other writer');
  const newer = fs.readFileSync(f.destination);
  await assert.rejects(registry.read(read.workspace.id), storedFailure);
  await assert.rejects(registry.checkpoint(read.workspace.id, 'old writer'), storedFailure);
  await assert.rejects(registry.forget(read.workspace.id), storedFailure);
  assert.ok(!f.events.includes('unlink'));
  assert.deepEqual(fs.readFileSync(f.destination), newer);
});

test('unlink or directory-sync failure never confirms forget; absence after a failure is not success', async t => {
  const f = fixture(t);
  await f.make().create(makeWorkspace(f));
  const { registry, saved } = await f.open();
  const id = saved[0].experience.id;
  const bytes = fs.readFileSync(f.destination);
  f.faults.unlink = true;
  await assert.rejects(registry.forget(id), storedFailure);
  assert.deepEqual(fs.readFileSync(f.destination), bytes);
  f.faults.unlink = false;
  f.faults.directorySync = true;
  await assert.rejects(registry.forget(id), e => storedFailure(e) && e.unconfirmedMutation);
  assert.equal(fs.existsSync(f.destination), false);
  f.faults.directorySync = false;
  const events = f.events.slice();
  await assert.rejects(registry.forget(id), storedFailure);
  await assert.rejects(registry.checkpoint(id, 'cannot recreate missing record'), storedFailure);
  await assert.rejects(registry.create('other', makeWorkspace(f, { id: 'different' })), storedFailure);
  assert.deepEqual(f.events, events);
  assert.equal(fs.existsSync(f.destination), false);
  // A new owner enumerates what is actually present; it does not report the
  // previous failed deletion as successful.
  assert.deepEqual((await f.open()).saved, []);
});

for (const fault of ['directorySync', 'cleanup']) {
  test(`unconfirmed first persist after ${fault} blocks queued duplicate and capacity writes until reopen`, async t => {
    const f = fixture(t);
    const { registry } = await f.open(2);
    const retained = makeWorkspace(f, { id: 'retained', checkpoint: 'previous' });
    await registry.create('retained', retained);
    const previous = fs.readFileSync(f.file('retained'));
    const candidate = makeWorkspace(f, { id: 'issued', origin: 'SAVED_SOURCE', record: savedRecord(f.modules, false) });
    const next = makeWorkspace(f, { id: 'next' });
    const blocked = e => storedFailure(e) && /must be reopened/.test(e.message);
    f.events.length = 0;
    f.faults[fault] = true;
    const failure = assert.rejects(registry.create('example', candidate),
      e => storedFailure(e) && e.unconfirmedMutation);
    const duplicate = assert.rejects(registry.create('alternate', candidate), blocked);
    const excess = assert.rejects(registry.create('next', next), blocked);
    const write = assert.rejects(registry.checkpoint(retained.id, 'unchanged'), blocked);
    await Promise.all([failure, duplicate, excess, write]);
    assert.equal(f.events.filter(event => event === 'rename').length, 1);
    assert.deepEqual(fs.readFileSync(f.file('retained')), previous);
    const published = fs.readFileSync(f.destination);
    assert.equal(published.toString(), f.codec.encode(candidate));
    assert.equal(fs.existsSync(f.file('alternate')), false);
    assert.equal(fs.existsSync(f.file('next')), false);
    f.faults[fault] = false;
    const events = f.events.slice();
    await assert.rejects(registry.read(retained.id), blocked);
    await assert.rejects(registry.forget(retained.id), blocked);
    assert.deepEqual(f.events, events);

    const reopened = await f.open(2);
    assert.deepEqual(reopened.saved.map(item => item.experience.id).sort(), ['issued', 'retained']);
    assert.deepEqual(await reopened.registry.read(candidate.id), candidate);
    await assert.rejects(reopened.registry.create('alternate', candidate), storedFailure);
    await assert.rejects(reopened.registry.create('next', next), storedFailure);
    assert.deepEqual(fs.readFileSync(f.destination), published);
    assert.deepEqual(fs.readFileSync(f.file('retained')), previous);
    await reopened.registry.forget(retained.id);
    await reopened.registry.create('next', next);
    assert.deepEqual((await f.open(2)).saved.map(item => item.experience.id).sort(), ['issued', 'next']);
    assert.deepEqual(fs.readFileSync(f.destination), published);
  });
}

test('unconfirmed checkpoint does not let a queued forget act on stale bytes', async t => {
  const f = fixture(t);
  const { registry } = await f.open();
  const stored = makeWorkspace(f);
  await registry.create('example', stored);
  f.events.length = 0;
  f.faults.directorySync = true;
  const checkpoint = assert.rejects(registry.checkpoint(stored.id, 'new checkpoint'),
    e => storedFailure(e) && e.unconfirmedMutation);
  const forget = assert.rejects(registry.forget(stored.id),
    e => storedFailure(e) && /must be reopened/.test(e.message));
  await Promise.all([checkpoint, forget]);
  assert.ok(!f.events.includes('unlink'));
  const current = fs.readFileSync(f.destination);
  f.faults.directorySync = false;
  const reopened = await f.open();
  assert.equal((await reopened.registry.read(stored.id)).checkpoint, 'new checkpoint');
  assert.deepEqual(fs.readFileSync(f.destination), current);
});

test('definitive create refusal does not close the registry or consume a slot', async t => {
  const f = fixture(t, 8192);
  const { registry } = await f.open(2);
  const retained = makeWorkspace(f);
  await registry.create('example', retained);
  const original = fs.readFileSync(f.destination);
  const next = makeWorkspace(f, { id: 'next' });
  const oversized = makeWorkspace(f, { id: 'oversized', checkpoint: 'x'.repeat(8192) });
  const duplicateLocator = assert.rejects(registry.create('example', next),
    e => storedFailure(e) && !e.unconfirmedMutation);
  const sizeFailure = assert.rejects(registry.create('oversized', oversized),
    e => storedFailure(e) && !e.unconfirmedMutation);
  await Promise.all([duplicateLocator, sizeFailure, registry.create('next', next)]);
  assert.deepEqual(fs.readFileSync(f.destination), original);
  assert.equal(fs.existsSync(f.file('oversized')), false);
  assert.deepEqual(await registry.read(next.id), next);
});
