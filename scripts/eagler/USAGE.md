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

Notes for anyone investigating:

- `?chunkunload=capped` (`window.__eaglerChunkUnloadHardCap`) is plumbed through the shell and worker boot payload, but nothing in the 26.2-0.5 client or server WASM reads it; it has no effect in this build.
- `?perfdebug` does enable `[EagPerf]` diagnostics (chunk residency, unload queue, per-type entity ticks) and is useful evidence for an upstream report. At idle spawn the cache is stable (no pending unloads).
- Isolation test: open the standalone `eaglercraft-26.2-0.5.html` from the repository root directly in a browser. It uses its own IndexedDB storage with no loader/bridge involved, which separates the game build from the ID 5 storage path.
- Fix shipped here: `eaglercraftXOpts.meshWorkers` in `eaglercraft-26.2-0.5.html` now defaults to off (`window.location.search.indexOf("meshworkers") >= 0` — worker meshing only when explicitly opted in via `?meshworkers=1..4`). Chunk meshing then runs on the main thread; on low-end machines that can cost some smoothness, but mined drops now settle and can be picked up. The loader fetches the game from this repository, so the fix is picked up automatically. `?nomesh` is now a no-op (workers are off by default), and `?singlethread` still disables all workers. An upstream fix in the worker-result application path (preserving live entity state across mesh-result/epoch reloads) would allow re-enabling the pool by default.
