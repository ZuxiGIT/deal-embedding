# Internal saved-workspace storage

This is an internal storage mechanism, not a public API or Session activation
implementation. The private registry provides the storage seam for trusted
host lifecycle integration without taking over controller policy.

## `SavedWorkspace.ets`

A version-1 whole-record codec over the existing `SavedRecordCodec`. One record
carries:

- the exact accepted `deal`/`ui` source pair, never normalized;
- `id`, `title`, `origin`, `attempts` and the explicit `target`;
- the existing compatibility/request record (`SavedRecord`);
- the opaque authoritative checkpoint text (`string` or `null`).

A **new write** must name the issued target `screen`, `chat` or `card`; there is
no default. A record read from earlier storage may instead carry `null` (also a
missing key) or `""`; decoding preserves that historical fact exactly. An
ordinary checkpoint update of such a record preserves the historical target
fact and does not turn it into an issued target, admit a candidate or mount a
live Session. A complete replacement is a new write and therefore requires an
issued target.

Attempt counts are written only as nonnegative safe integers; nonintegral,
negative and unsafe writes are refused. Reading retains Android's historical
normalization: a stored negative integer becomes zero, while stored
nonintegral/unsafe values remain unreadable.

The checkpoint is never parsed as application state; unsupported text is
preserved exactly. Reading follows Android's stored-value behavior: an absent
title becomes `"Workspace"` and an absent or unrecognized storage origin becomes
`SAVED_SOURCE`. A missing required field, an unknown record version or a
non-string scalar is unreadable data and is refused rather than guessed.

Storage origin is the uppercase Android form. The host's public Experience
origin is lowercase; the registry maps storage to controller bootstrap as
follows:

| storage `origin` | public Experience origin |
| --- | --- |
| `AI_SOURCE` | `generated` |
| `CATALOGUE` | `catalogue` |
| `SAVED_SOURCE` | `supplied` |

`withCheckpoint(value)` returns a copy with every source, metadata and
compatibility field unchanged and only the checkpoint replaced. A `null` value
means no checkpoint was available in this update, so the existing text is
preserved rather than cleared; `""` is an explicit empty checkpoint.

## `PrivateWorkspaceFile.ets`

A small composition of `SavedWorkspaceCodec` and the existing
`PrivateRecordFile`. The caller supplies the trusted application `filesDir`, a
safe name component, byte/text bounds and an already-configured
`SavedRecordCodec`.

- `read()` returns `null` only when the private file is absent. Existing bytes
  are strictly decoded; unreadable bytes reject and are left in place.
- `readSource()` reads only version-1 metadata and source; it retains the exact
  file bytes even if the remaining fields cannot be strictly decoded.
- `readExpected(expected)` checks that the current file still matches those
  exact retained bytes before strictly decoding the entire workspace.
- `create(workspace)` writes one complete new record, requires an issued target
  and refuses any existing destination.
- `replace(expected, workspace)` validates the exact previously read bytes under
  the private-file writer lock and publishes the complete new record; it is a
  new write and requires an issued target.
- `checkpoint(expected, value)` is an ordinary checkpoint update. It decodes the
  retained source, metadata and compatibility record from the same exact
  `expected` bytes it presents to the private-file replacement precondition, so
  a separately supplied workspace cannot be mixed in. It changes only the
  opaque checkpoint and preserves a historical `null`/missing/`""` target.
- `remove(expected)` verifies readable metadata/source and removes only the
  exact existing record while holding the same cooperating-writer lock. It
  syncs the directory before confirming deletion, and never unlinks the
  permanent lock or unrelated files.

`create`, `replace` and `checkpoint` return the exact published bytes after
confirmed success, avoiding a subsequent read that could adopt a different
writer's version. Each successful write writes, syncs, renames and syncs the directory once.
The mechanism does not merge arbitrary fields outside the checkpoint update,
create a missing record, decode checkpoint values, reclaim orphan staging data
or decide whether a saved source is compatible.

## Cold inventory

`PrivateWorkspaceFile.listLocations(filesDir, maximumEntries, maximumBytes,
maximumUnits, records)` is a read-only scan of the existing
`deal-embedding-<name>.record` namespace. The trusted caller must own that
entire namespace in the supplied existing local `filesDir` for workspace files
and keep it quiescent for the scan. The app directory may contain unrelated
entries, but unrelated writers must not use this private record namespace.
There is no new directory, secondary index, or filename migration. Mapping a
live host's storage scopes to owned directories is not part of this mechanism.

The scan returns `{name, id}` pairs. `name` is the component for reopening the
file; `id` is the exact ID in the version-1 workspace envelope, not derived from
the name. No title sorting, identity registration, or deduplication happens
here. Like Android's discovery by saved key, finding an identity does not
require validating compatibility or restoring a checkpoint: a readable
version-1 envelope with a string ID is listed even if its target or nested
compatibility record is missing or unsupported. This does not relax `read()`
or make the workspace runnable.

`maximumEntries` must be a positive integer no greater than 2,147,483,646 so
`maximumEntries + 1` fits the native signed 32-bit listing limit. The SDK lists
at most `maximumEntries + 1` matching top-level names, excluding lock and
pending filenames. The extra match detects overflow before opening any record.
Each record is read sequentially within the byte/text bounds; only its locator
and ID are retained. The bound limits returned names and record reads, not how
many directory entries the SDK has to traverse.

A successful empty scan returns `[]`. A missing/unavailable directory, an
invalid record filename, a listed record that cannot be read (including one
that disappears), or an unreadable identity envelope rejects instead of
returning a partial or empty result. An unknown outer envelope version is not
interpreted. Failure leaves all records in place. This low-level identity-only
scan remains available separately from the registry's source-bearing scan.

## Private workspace registry

The trusted host opens one owner before controller bootstrap:

```ts
const opened = await PrivateWorkspaceRegistry.open(filesDir, maximumEntries,
  maximumBytes, maximumUnits, records);
```

`records` is an already configured `SavedRecordCodec`; the other arguments
retain the bounds and directory contract above. `opened.saved` is the exact
controller bootstrap `saved` value (JSON shape):

```text
[{experience:{id,title,origin,attempts},source:{deal,dealui}}]
```

The registry retains the decoded identity → private filename mapping and the
exact read bytes independently of that projection. Source and metadata are
read through the same envelope codec as strict reads. An invalid/missing
nested compatibility record, target or checkpoint does not prevent listing a
readable source; a strict read can still reject it. No compatibility verdict or
checkpoint is sent to the controller in the saved inventory. Duplicate decoded
IDs, unreadable metadata/source, unknown outer format, missing files and
bound violations reject the whole bootstrap with classified, fixed messages;
there is no partial inventory or automatic cleanup. Entries are sorted by title,
then by ID. The host chooses realistic bounds: memory retains at most
`maximumEntries` full bounded byte records plus the decoded bootstrap source
pairs, and one record's temporary decoding buffers at a time.

`opened.registry` is the sole event-loop owner of those saved records for this
host lifetime. Its operations are serialized in call order:

- `read(id): Promise<SavedWorkspace>` checks the current file against the
  owner's exact bytes and performs strict decoding. The caller must still
  compare the saved identity with independently obtained shipped pack/compiler
  and current contracts, recheck the requested target and compile/check the
  actual source before any cold run. No inference or mount here.
- `create(name, workspace): Promise<void>` persists a complete checked
  `SavedWorkspace` on first run, only after the host prepares it and before
  activation. The ID is independently issued; the safe locator is supplied by
  the host (it may equal the issued ID if a safe component). Existing IDs,
  locators and excess entries are refused. Supply the accepted exact source
  pair, storage origin, metadata, issued target, `SavedRecord` (no request for
  supplied sources), and opaque checkpoint or null. There is no default target
  or invented compatibility identity. Preparation alone must not call this.
- `checkpoint(id, value): Promise<void>` replaces the checkpoint against the
  bytes from the last confirmed create/checkpoint or cold read. It cannot
  create a missing record or adopt another writer's changed bytes. It updates
  the owned byte precondition from the successful write result only.
- `forget(id): Promise<void>` is for a registered saved Experience, after the
  host has stopped/flushed its owners and settled any preparation/session
  transitions. Forget of an unpersisted preparation is handled by the host
  without a storage operation. Deletion uses the exact retained bytes and is
  only confirmed after unlink and directory fsync. On success the registry
  removes the entry and rejects all later checkpoint/read/forget operations
  for that ID; it cannot issue that ID again during this host lifetime.

The FIFO permits unrelated operations after definitive failures, such as a
refused precondition or a failed write before publication. If a rename or
unlink succeeds but cleanup, directory sync or lock close subsequently fails,
`PrivateRecordFailure` reports `STORAGE_FAILED` with internal
`unconfirmedMutation: true`. The entire registry then fails closed: even
already queued operations reject before accessing files, since its identity,
locator, byte and capacity inventory may be stale. The owning host must report
the failure, stop runtime owners and explicitly open a new registry from the
private directory. Reopen enumerates the records actually present; it does not
retroactively confirm any failed write or deletion. No operation assumes
absence means successful deletion or retries an unconfirmed save as a fresh
workspace. This is one owner per quiescent
private namespace, not a cross-process registry/index; per-file locking protects
cooperating writer preconditions but does not coordinate identity issuance or
namespace-wide enumeration across hosts. The caller owns those constraints,
contract/target admission, live rechecks, Session activation/close/shutdown,
source replacement policy and any other per-Experience store. This module
does not assert that a Session exists or install a background driver.
