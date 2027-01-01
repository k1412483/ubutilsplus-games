# ID 5 test and diagnostic commands

From the repository root, run `npm ci` and then:

- `npm test` runs all automatic Node tests.
- `npm run test:eagler` runs only the ID 5 adapter, loader, and storage tests.

The optional browser diagnostics require `playwright-core` and a Chromium executable. Install Playwright separately (for example, `npm install --no-save --package-lock=false playwright-core`) and set `EAGLER_CHROMIUM` to the executable path before running:

- `npm run probe:eagler:browser` tests the sandbox and storage relay fixtures. The integrated-server worker normally talks to the host bridge over a direct MessagePort (registered through the loader frame); if the host never acknowledges it, the worker automatically falls back to the frame relay.
- `npm run probe:eagler:extension` tests the extension with a renderer fixture.
- `npm run probe:eagler:game` runs the actual game using a fixture host. This is slow; set `EAGLER_PROBE_SAVE=1` and `EAGLER_PROBE_RELOAD=1` to also test saving and reopening a world. Alternatively, set `EAGLER_PROBE_MESH_PREWARM=1` to simulate capable-device hints and check that the runtime applies its capable-device mesh worker floor (without creating a world).

These diagnostics use isolated browser data and are not a substitute for testing in a real PenguinMod project. Public game, loader, and extension paths remain at the repository root for compatibility.

## Known upstream issue: dropped items snap back to the mined spot (26.2-0.5)

Symptom: a mined block breaks normally and drops its item, but the item falls/bounces, then repeatedly teleports back to the mined position and cycles there; it cannot be picked up. (The block itself breaks and renders correctly — only the dropped item entity is affected.)

Status: FIXED in this repository. Root cause: the background mesh-worker threads. Chunk sections are meshed in worker threads and results are applied asynchronously on the main thread (with an adaptive worker pool: trials, retirements, table-epoch reload invalidations). Applying those results resets dropped-item entities to their spawn-time position, so a freshly mined drop keeps snapping back to where the block was mined and can never settle or be picked up. The server-side item entity is healthy throughout (verified across ~240 sandbox probes, including natural no-teleport play at probe241, where mined drops rest bit-identical and pick up server-side); the corruption is in the client's rendered entity state when mesh workers are enabled. Confirmation came from the reporter's A/B test in their own environment (20-40 FPS, small or maximized window, both standalone file and PenguinMod loader): disabling mesh workers (`?nomesh`) made mined drops behave normally immediately; re-enabling them brings the defect back. The sandbox never reproduced it because its software renderer runs at ~5 FPS, where the worker-result timing races apparently do not bite. Fixed by defaulting mesh workers OFF in the shell boot opts (see below); `?meshworkers=N` remains as an explicit opt-in/diagnostic override.

What sandbox testing has ruled out:

- The ID 5 storage path: RPC issuance is creation-ordered end to end (adapter gate, single sticky transport choice, host resolves on transaction commit; `openDB()` caches its promise so the execute path has no await-ordering gap), and mined blocks persist, so saves/loads are not rolling back. The standalone file (no loader/bridge) shows the same defect.
- Chunk unload/reload by itself: a fill-destroy drop survived a 400-block teleport unload/reload cycle with bit-identical position and picked up normally afterward.
- Drop creation in general: summon, loot-spawn, and fill-destroy drops tick, fall, rest, persist, and pick up correctly in a live session, including a fill-destroy drop followed by real W-hold walking legs. Drops produced by actual mouse mining were also tested end to end in fresh standalone sessions: the mined spruce-log drop rests bit-identical over its full 300 s lifetime, picks up normally when teleported onto or walked onto, still picks up after a 400-block chunk unload/reload cycle, and a drop mined after its chunk was unloaded and reloaded earlier in the same session also picks up normally by walking. Five targeted server-WASM patches (section accessibility force, isEmpty bypass, enumeration range, unload-drainer predicate) all came back negative, and decompilation shows the entity-section/chunk-status machinery matches upstream Minecraft 26.2 logic in every decoded path.

Also ruled out: pause/resume while a mined drop exists, drops falling across an entity-section boundary, window size (reporter: still happens in a small window), pausing as a remedy (does not reliably help), and teleport-staging masking the defect (natural no-teleport play is healthy server-side). The successful discriminator was the reporter's `?nomesh` A/B test in a real-browser environment, which the sandbox cannot replicate (software rendering, ~5 FPS vs the reporter's 20-40 FPS).

## Server generation throughput patch (26.2-0.5)

Newly encountered (and post-unload regenerated) chunks generated slowly because the integrated server's generation layer artificially capped dispatch at 2 tasks per layer invocation (an adaptive controller could raise it only to 4 when recent tasks were very cheap), and because chunk noise fills repeatedly yielded the TeaVM fiber, each switch costing a full event-queue round trip (baseline `?perfdebug` probe: one interval showed `noiseFill active794ms wall3179ms yield=2385ms`).

Fix shipped here (7 bytes changed in the inline server WASM payload; `data-size` updated, no other payload touched):

- Generation batch size: every write of the batch-size global is now 16 instead of 2/4 — the class-init value and all three adaptive-controller writes (raise/lower/default). The dispatcher therefore runs up to 16 generation tasks per layer invocation instead of 2. This applies to all chunk generation (new, unloaded-then-regenerated, any distance), not just spawn-area chunks.
- `Thread.yield()` time slice: yield count threshold 30 → 63 calls and slice length 100ms → 500ms, so long noise fills switch fibers roughly 10× less often. The server is a dedicated worker thread, so this does not block rendering; worst-case packet-processing delay during a continuous generation burst grows toward the slice length, the same trade-off already inherent in multi-second generation tasks.

Mesh workers remain OFF by default (see the dropped-item issue above); this patch is server-side only and does not re-enable them.

Verification: `?perfdebug` logs now show `batch=16` (was 2). In the 2-core SwiftShader sandbox both builds are CPU-saturated (software rendering competes with the server worker), so sandbox throughput gains are modest (yield stalls reduced; the 2.4s yield-stall interval disappeared); the dispatch-cap win applies where CPU is idle, i.e. real GPU hardware. To revert, restore the original payload bytes (batch writes 2/4, yield thresholds 30 and 100ms).

Notes for anyone investigating:

- `?chunkunload=capped` (`window.__eaglerChunkUnloadHardCap`) is plumbed through the shell and worker boot payload, but nothing in the 26.2-0.5 client or server WASM reads it; it has no effect in this build.
- `?perfdebug` does enable `[EagPerf]` diagnostics (chunk residency, unload queue, per-type entity ticks) and is useful evidence for an upstream report. At idle spawn the cache is stable (no pending unloads).
- Isolation test: open the standalone `eaglercraft-26.2-0.5.html` from the repository root directly in a browser. It uses its own IndexedDB storage with no loader/bridge involved, which separates the game build from the ID 5 storage path.
- Fix shipped here: `eaglercraftXOpts.meshWorkers` in `eaglercraft-26.2-0.5.html` now defaults to off (`window.location.search.indexOf("meshworkers") >= 0` — worker meshing only when explicitly opted in via `?meshworkers=1..4`). Chunk meshing then runs on the main thread; on low-end machines that can cost some smoothness, but mined drops now settle and can be picked up. The loader fetches the game from this repository, so the fix is picked up automatically. `?nomesh` is now a no-op (workers are off by default), and `?singlethread` still disables all workers. An upstream fix in the worker-result application path (preserving live entity state across mesh-result/epoch reloads) would allow re-enabling the pool by default.
