# Internal saved-workspace storage

This is an internal storage mechanism. Nothing here is exported from
`ohos/embedding/Index.ets`, wired to `EmbeddingHost`, or routed into a live
Session. It adds no controller policy and no public API.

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
origin is lowercase; this documentation is the only mapping and no new public
API is added:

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
  are decoded; unreadable bytes reject and are left in place.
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

Each successful commit writes, syncs, renames and syncs the directory once.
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
interpreted. Failure leaves all records in place. There is no live bootstrap
integration or recovery policy here.
