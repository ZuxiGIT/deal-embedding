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
