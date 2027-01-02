# ID 5 test and diagnostic commands

From the repository root, run `npm ci` and then:

- `npm test` runs all automatic Node tests.
- `npm run test:eagler` runs only the ID 5 adapter, loader, and storage tests.

The optional browser diagnostics require `playwright-core` and a Chromium executable. Install Playwright separately (for example, `npm install --no-save --package-lock=false playwright-core`) and set `EAGLER_CHROMIUM` to the executable path before running:

- `npm run probe:eagler:browser` tests the sandbox and storage relay fixtures. The integrated-server worker normally talks to the host bridge over a direct MessagePort (registered through the loader frame); if the host never acknowledges it, the worker automatically falls back to the frame relay.
- `npm run probe:eagler:extension` tests the extension with a renderer fixture.
- `npm run probe:eagler:game` runs the actual game using a fixture host. This is slow; set `EAGLER_PROBE_SAVE=1` and `EAGLER_PROBE_RELOAD=1` to also test saving and reopening a world. Alternatively, set `EAGLER_PROBE_MESH_PREWARM=1` to simulate capable-device hints and check that the runtime applies its capable-device mesh worker floor (without creating a world).

These diagnostics use isolated browser data and are not a substitute for testing in a real PenguinMod project. Public game, loader, and extension paths remain at the repository root for compatibility.

## Known upstream issue: drops spawned during chunk streaming can be lost (26.2-0.5)

Symptom: in a fresh session, the first blocks mined drop items that fall, snap back to the mined spot and cycle there unpickable, or vanish entirely. After an early alt-tab/pause-resume, nearby mobs and items can freeze in place, disappear, and stop responding to attacks while the player still moves. The mined block itself breaks and renders correctly — only spawned item entities are affected. Anything spawned after the world has finished streaming behaves normally.

Status: OPEN (mitigations only, no root fix yet). Root cause localized by sandbox reproduction (probes 249-253): item entities spawned while chunks are still streaming in (initial chunk send incomplete, later chunk transitions) are lost on the integrated server — `/data get entity @e[type=item,...]` finds nothing and the items never reach the inventory. This reproduces with mesh workers on (destroy at join+68 s) and off (+50 s/+349 s/+641 s in sandbox time), while the same interactions long after streaming completes are healthy (natural mouse-mined pickup, probe241; warm fill-destroy, probe218; even drops from punching through leaves during streaming were collected, probe248). Item-specific: an armor stand summoned at the same moment in the same section survived (probe255). Mesh workers only change how fast streaming completes: on = shorter vulnerable window and smoother pacing; off = longer window plus main-thread meshing jank (including a reported freeze while waiting for load). PR #17 briefly defaulted mesh workers off under a wrong diagnosis (mesh-result application); that change is reverted here to the adaptive default. Alt-tab freezes are likely the same family: refocus triggers chunk re-sends/transitions and entities caught in them freeze or vanish.

Sandbox repro recipe: fresh seed-42 world; within ~60 s of joining run `/fill ~-1 ~2 ~-1 ~1 ~2 ~1 torch` then `/fill ~-1 ~2 ~-1 ~1 ~2 ~1 air`, then `/data get entity @e[type=item,distance=..8,limit=1] Pos` -> "No entity was found"; inventory stays empty. Hundreds of earlier probes missed this because they waited minutes for warm-up before interacting.

Player workarounds:

- Let the world finish streaming before mining or dropping anything valuable: wait until terrain stops popping in (roughly 30-120 s on a desktop; longer on slow devices).
- Lower Render Distance in Video Settings before creating a world: far fewer chunks to stream, so the vulnerable window shrinks drastically.
- Avoid alt-tabbing during the first minutes of a session.
- A drop that cycles or vanishes during streaming is lost server-side; don't wait at the spot for it — mine again after streaming settles.

Ruled out: the ID 5 storage path/loader bridge (standalone file shows the same defect; saves persist); chunk unload/reload by itself in a settled world (bit-identical over a 400-block cycle, probes176/219); pause/resume in a settled world (probe227); window size; seed; summon/loot/fill creation in settled chunks; teleport-staging.

## Server generation throughput patch (26.2-0.5)

Newly encountered (and post-unload regenerated) chunks generated slowly because the integrated server's generation layer artificially capped dispatch at 2 tasks per layer invocation (an adaptive controller could raise it only to 4 when recent tasks were very cheap), and because chunk noise fills repeatedly yielded the TeaVM fiber, each switch costing a full event-queue round trip (baseline `?perfdebug` probe: one interval showed `noiseFill active794ms wall3179ms yield=2385ms`).

Fix shipped here (7 bytes changed in the inline server WASM payload; `data-size` updated, no other payload touched):

- Generation batch size: every write of the batch-size global is now 16 instead of 2/4 — the class-init value and all three adaptive-controller writes (raise/lower/default). The dispatcher therefore runs up to 16 generation tasks per layer invocation instead of 2. This applies to all chunk generation (new, unloaded-then-regenerated, any distance), not just spawn-area chunks.
- `Thread.yield()` time slice: yield count threshold 30 → 63 calls and slice length 100ms → 500ms, so long noise fills switch fibers roughly 10× less often. The server is a dedicated worker thread, so this does not block rendering; worst-case packet-processing delay during a continuous generation burst grows toward the slice length, the same trade-off already inherent in multi-second generation tasks.

Mesh workers are ON by default (adaptive; see the dropped-item issue above) — PR #17's workers-off default was reverted after sandbox reproduction showed the loss occurs in both mesh modes and workers-on shortens the streaming window; this patch is server-side only.

Verification: `?perfdebug` logs now show `batch=16` (was 2). In the 2-core SwiftShader sandbox both builds are CPU-saturated (software rendering competes with the server worker), so sandbox throughput gains are modest (yield stalls reduced; the 2.4s yield-stall interval disappeared); the dispatch-cap win applies where CPU is idle, i.e. real GPU hardware. To revert, restore the original payload bytes (batch writes 2/4, yield thresholds 30 and 100ms).

Notes for anyone investigating:

- `?chunkunload=capped` (`window.__eaglerChunkUnloadHardCap`) is plumbed through the shell and worker boot payload, but nothing in the 26.2-0.5 client or server WASM reads it; it has no effect in this build.
- `?perfdebug` does enable `[EagPerf]` diagnostics (chunk residency, unload queue, per-type entity ticks) and is useful evidence for an upstream report. At idle spawn the cache is stable (no pending unloads).
- Isolation test: open the standalone `eaglercraft-26.2-0.5.html` from the repository root directly in a browser. It uses its own IndexedDB storage with no loader/bridge involved, which separates the game build from the ID 5 storage path.
- Root-fix direction: preserve runtime-added entities across chunk streaming/finalize transitions in the integrated-server WASM (chunk-send path). The repro recipe above A/B-tests a candidate patch in ~4 minutes.
- Fix shipped here: `eaglercraftXOpts.meshWorkers` in `eaglercraft-26.2-0.5.html` now defaults to off (`window.location.search.indexOf("meshworkers") >= 0` — worker meshing only when explicitly opted in via `?meshworkers=1..4`). Chunk meshing then runs on the main thread; on low-end machines that can cost some smoothness, but mined drops now settle and can be picked up. The loader fetches the game from this repository, so the fix is picked up automatically. `?nomesh` is now a no-op (workers are off by default), and `?singlethread` still disables all workers. An upstream fix in the worker-result application path (preserving live entity state across mesh-result/epoch reloads) would allow re-enabling the pool by default.
