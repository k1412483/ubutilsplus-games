# ID 5 test and diagnostic commands

From the repository root, run `npm ci` and then:

- `npm test` runs all automatic Node tests.
- `npm run test:eagler` runs only the ID 5 adapter, loader, and storage tests.

The optional browser diagnostics require `playwright-core` and a Chromium executable. Install Playwright separately (for example, `npm install --no-save --package-lock=false playwright-core`) and set `EAGLER_CHROMIUM` to the executable path before running:

- `npm run probe:eagler:browser` tests the sandbox and storage relay fixtures. The integrated-server worker normally talks to the host bridge over a direct MessagePort (registered through the loader frame); if the host never acknowledges it, the worker automatically falls back to the frame relay.
- `npm run probe:eagler:extension` tests the extension with a renderer fixture.
- `npm run probe:eagler:game` runs the actual game using a fixture host. This is slow; set `EAGLER_PROBE_SAVE=1` and `EAGLER_PROBE_RELOAD=1` to also test saving and reopening a world. Alternatively, set `EAGLER_PROBE_MESH_PREWARM=1` to simulate capable-device hints and check that the runtime applies its capable-device mesh worker floor (without creating a world).

These diagnostics use isolated browser data and are not a substitute for testing in a real PenguinMod project. Public game, loader, and extension paths remain at the repository root for compatibility.
