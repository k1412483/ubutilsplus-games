# Eaglercraft ID 5 persistent-storage work in progress

**Not ready for use.** This branch does not yet add persistent game saves.
`penguinmod_repo_game_loader.js` is only a host-side IndexedDB component, not a
complete PenguinMod extension. The launcher does not yet initialize it, and
`loader.html` does not yet perform preflight, inject an IndexedDB adapter, or
relay requests. Consequently ID 5 retains its previous frame-local storage
behavior; do not rely on it to persist worlds or preferences.

The host component opens `pm_repo_game_loader_eagler_storage_v1` on the origin
of the page running it, partitions file records by
`[eaglercraft-26.2-0.5, databaseName, path]` and preferences by
`[eaglercraft-26.2-0.5, key]`, and supports basic reads, writes, bounded listing
and deletion. A preflight performs an atomic test write/delete and returns a
preference snapshot. It is designed to accept messages only from a launcher
window and channel explicitly registered by its caller. This component does
not automatically locate a launcher, generate a secure channel, or import
saves from other origins.

Static inspection of the embedded client and server WASM found
`IndexedDBFilesystem`, `filesystem`, `path`, `{path:pat,data:dat}` and
`store.openCursor` strings in both, as well as `level.dat`. The HTML supplies a
separate server-worker bootstrap. These strings are evidence for the API that
an adapter must support, not proof that an adapter works or that a particular
worker configuration is active. Both page and worker storage access must be
accounted for. The preflight probe does not guarantee that later writes cannot
fail (for example, due to quota exhaustion).

## Browser observations and an integration path

A headless Chromium 143 test of the checked-in ID 5 artifact through the
current loader (local HTTP host; game request served from the checkout; normal
web security and unchanged iframe sandbox) observed:

- The game page's `indexedDB.open` throws `SecurityError` for both `worlds`
  and `resourcePacks`, after which the client reports a RAMDisk fallback.
- Opening Singleplayer enables and boots an integrated-server Web Worker. It
  independently reports the same IndexedDB denial and `worlds` RAM fallback.
  This establishes the failure mechanism in that test environment, not every
  PenguinMod deployment or a successful save/reload test.

Static inspection found no `WorkerFilesystemBridge`, `eaglerFsRequest`, or
`eaglerFsReply` strings in either embedded WASM module. A related, **unverified**
source revision ([f73bff9](https://github.com/kingjoeishere/Eaglercraft-26.2-Workspace/commit/f73bff91f0f0840bc958c09ab536dbba1e146b2e))
contains a worker filesystem bridge and a useful IndexedDB adapter reference;
these strings do not establish whether the shipped build is source-equivalent,
so its bridge cannot be assumed to exist in this artifact. Its filesystem code
illustrates array keys, `filesystem` object store, `{path, data}` records,
requests, cursor continuation and transaction-completion events; its bulk writes
and deletes need atomic transactions. The host component now supports an atomic
batch of puts/deletes, but it is not yet connected to the game.

A plausible, still unimplemented approach is to inject the client adapter
before game boot and intercept **only** the identified server-worker bootstrap
at worker creation. Since the packaged bootstrap is already a self-contained
Blob, the embedding code could retain the Blob when its URL is created and make
an ID 5 worker Blob that prepends a bootstrap shim to the original Blob, without
rewriting the compiled HTML or WASM. A dedicated `MessageChannel`, delivered
before the game's boot message, could route that worker's requests via the game
page and loader to the same host store as page requests. A loader-generated,
unpredictable session channel, exact `event.source` checks, independent request
IDs and transferable ArrayBuffers are required. The worker bootstrap must not
see bridge control messages, and unrelated workers must not be intercepted.
A Chromium proof of concept in `test_eagler_browser_probe.cjs` exercises this
Blob-prefix technique, message ordering and an ArrayBuffer transfer in a
sandboxed opaque-origin fixture; it also checks that an unrelated worker is not
wrapped. It does **not** inject the shim into the actual game worker.
The adapter must preserve IndexedDB event ordering and atomic transaction
semantics rather than mapping each request to a separate host transaction.
Preflight and runtime write failures must stop the game visibly rather than
allow RAM fallback; preference write failures must also be surfaced. This
approach still needs implementation, exact-client tests and a real
save/reload acceptance test before it is safe to use.

The existing game artifact, its ID 5 mapping, and iframe sandbox are unchanged.

## Tests and remaining work

Run `npm ci`, `node --check penguinmod_repo_game_loader.js`,
`node test_loader_runtime.cjs`, and `node test_eagler_storage_bridge.cjs`.
The host tests use `fake-indexeddb`; they do not test the compiled client,
a real browser, or a PenguinMod project. The runtime test marks the missing
integration as TODO.

For the optional baseline browser diagnostic, install `playwright-core`
separately, set `EAGLER_CHROMIUM` to a Chromium executable, then run
`node test_eagler_browser_probe.cjs --worker`. The script expects the current
broken fallback, and its pixel-coordinate navigation may need adjustment if the
UI or timing changes; it is not a persistence acceptance test. In this sandbox,
Chromium 143 was provided via `@sparticuz/chromium` and the browser was launched
with `--no-sandbox` at the OS process level, but **without** disabling browser
web security or changing the iframe sandbox.

To finish: integrate the host component into the actual unsandboxed PenguinMod
extension, implement preflight and source-checked relay in the launcher,
implement and test the client's IndexedDB and preference adapters including
worker access and error propagation, then verify the real game's API usage.
A browser acceptance test remains pending: in PenguinMod/Chromium launch ID 5,
create a world, make a recognizable change, save and exit, reload the same
project on the same browser origin, and check the world and preferences.
