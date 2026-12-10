# Opt-in checked compile worker

This helper is outside the production HAR module. For an explicit local harness, include `CheckedCompileWorkerWire.ets` alongside `CompileWorkerWire.ets` and the synchronized DEAL compiler with `compileProjectWithCheckpointJson`. Do not add a fallback to `compileCandidateWire`.

An opted-in worker can call `compileCheckedWorkerRequest` with the existing JSON `{reqId, deal, dealui, assets}` shape. It returns `{reqId, resultJson}`; leave timing, delivery, cancellation, and pending-request ownership with the existing adapter. An invalid outer envelope without a usable id throws. In this lane `assets` is an immutable JSON string supplied by the owning caller, **not** `getCompileAssets()`:

| Field | Contents |
| --- | --- |
| `modules`, `sourceFiles` | Compiler implementation module id → source bytes and id → file. Include `app` at `app.deal`, byte-equal to `deal`. |
| `externals`, `externalSourceFiles` | Explicit selected external specifier → declaration bytes and specifier → defining `.d.deal` file. No registration lookup, grants or permissions. |
| `frameworkModules` | Framework name → exact implementation file supplied above (not a second copy of the source). |
| `importTargets` | Source file → map of raw import specifier → selected defining file. Supply one map per file, including files with no imports. |
| `entryDeclarationSpecifiers` | Defining declaration file → external specifier allowed for that file in the generated entry. |
| `pack` | Exact pack source for `./platform.dealui-pack`. |

The helper validates selections against the existing in-memory project compiler. Implementation imports must resolve in that layout; declaration imports are limited to exact selected external keys. It does not discover files, infer aliases, or resolve `std/` imports. The selected entry is `experience_entry` and the project profile is DEAL v1.6. Decoded inputs are limited to 256 KiB combined and 64 units; replies above 8 MiB are refused, not truncated.

`checked-artifacts` is successful **compilation only**: compiler artifacts, the v3 report, `checkpointSchemaJs` from the same lowered project, and `compilerFacts`. Those facts carry the submitted application's ordered raw imports, the augmented application's ordered `AppState` field names (`declarations`), checked `packDigests` / `packVersions`, and the parsed issued pack's `issuedPackDigest` / `issuedPackVersion`. They are absent from failed or refused results. They do not establish issued providers, freshness, composition, restoration, target, or renderer constraints. It contains no candidate id, fixture script, or admission manifest. `checked-source-rejected`, `checked-project-rejected`, and `checked-compiler-failed` carry the compiler's v3 diagnostics; `checked-refused` carries a bounded reason/detail and no artifacts. Strict Deal UI failures at this checkpoint do not produce v3, so that path refuses explicitly. No checked result may be sent to the legacy admission handler. Isolated execution, restoration and manifest-based admission are not implemented here.

For `node --test tests/ohos/checked-worker/wire.test.cjs`, use the exact committed DEAL and Deal UI snapshots verified by that test, and set `DEAL_NATIVE_CHECKED_JVM_CLASSPATH` to the JVM production classes compiled from those same snapshots. The test invokes `ManifestOracle.java` with the actual source pair and checks all six facts against the JVM producer after successful `UiCheckpointCompiler` compilation.
