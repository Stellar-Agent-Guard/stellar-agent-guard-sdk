# File cursor store durability (`JsonFileCursorStore`)

`JsonFileCursorStore` (from the Node-only `stellar-agent-guard-sdk/fs` subpath)
is the file-backed `CursorStore` for `GuardTelemetryListener`. This page states
what it guarantees, what a crash can lose, and the cases where it must not be
used. The implementation is in [`src/fs.ts`](../src/fs.ts).

## Write sequence

Every changed cursor is written in the same order:

1. Serialize the cursor map to a complete JSON object.
2. Create a uniquely named temporary file in the **same directory** as the
   store (`<path>.<pid>.<counter>.tmp`) and write the full object to it.
3. Rename the temporary file over `path`.

The rename is in the same directory, so it is a single filesystem rename. A
reader opening `path` sees either the old complete JSON object or the new
complete JSON object, never a half-written one. A failed write removes the
temporary file and leaves the previous file in place. Concurrent `save()` calls
inside one process are queued, so they cannot interleave.

## Crash and power-loss behaviour

- **Process crash (for example `SIGKILL`).** At most the cursor save that was in
  flight is lost. The file at `path` is the previous complete cursor object, so
  a restart resumes from that cursor and re-fetches events after it. A crash
  can leave a stray `.tmp` file; it is never read and can be deleted.
- **What can be lost at most:** the most recent successful `save()`. The store
  never skips events after a process crash: the recovered cursor is equal to or
  older than the last save, so events are re-delivered (at-least-once), not
  dropped.
- **`fsync` is not called.** `JsonFileCursorStore` does not fsync the temporary
  file or the parent directory before or after the rename. On a power loss or
  kernel crash, the operating system may not have written the data or the rename
  yet: the store can revert to an earlier cursor, and filesystems that reorder
  metadata and data can leave an empty or truncated file that fails to load
  (`PolicyFileReadError` with `reason: "invalid_json"`, unless `recoverCorrupt:
  true` is set). For durable power-loss atomicity, use `writePolicyFile()`,
  which fsyncs the file and the directory, or a transactional store.
- **One writer per file.** Never point two store instances, or two processes,
  at the same path. Each instance keeps its own in-memory cursor map after its
  first load. If writer A and writer B both loaded the file, then A writes a key
  and B writes a different key from its stale map, B's rename drops A's update:
  the stream whose cursor was dropped replays old events, or a cursor can move
  backwards and duplicate events. Use one writer process per file, or give each
  listener its own file. If one instance serves both streams of one listener,
  that is one writer and is supported (records are scoped by `network`, `guard`
  and `stream`).
- **Network filesystems.** The atomicity guarantee depends on atomic
  same-directory rename. NFS, SMB/CIFS and some FUSE mounts may not make rename
  atomic or visible to other clients at once, and client caching can serve a
  stale file. Do not share a cursor file over a network filesystem across
  hosts; keep it on a local filesystem owned by one process, or use a
  transactional shared store with its own concurrency control.

## Evidence

The crash-atomicity test is in
[`tests/unit/fs.test.ts`](../tests/unit/fs.test.ts):
"keeps the previous complete cursor file and no temp file when a save fails"
pins that a failed save leaves the previous complete JSON file, removes no
other data and leaves no temp file. The neighbouring test "serializes
concurrent saves and leaves no temporary files behind" pins in-process
serialization.

## Related

- [Telemetry listener](api/telemetry-listener.md#durable-cursors-with-jsonfilecursorstore-issue-426)
- [Production readiness checklist](production-readiness.md#4-telemetry-cursor-durability)
- [`writePolicyFile()`](api-reference.md#node-only-filesystem-helpers-stellar-agent-guard-sdkfs)
  — atomic policy writes with `fsync`.
