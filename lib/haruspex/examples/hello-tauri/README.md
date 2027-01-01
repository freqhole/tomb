# hello-tauri

the tauri shell exposes the generic haruspex bridge. on first launch, choose a name to create an
identity or connect an existing device. closing without choosing either does not create a key,
identity or database; returning identities open directly into the social panel.

build the webview with `npm run build`. from the repository root, run
`make -C lib/haruspex/examples tauri`. the app uses persistent storage under
`hello-tauri/.data/default`. set `NAME=sluggo` to label another data directory, or set
`DATA=/path/to/data` to choose its directory explicitly. `make -C lib/haruspex/examples
clean-data` removes example data so first run appears again.

the selected profile name appears in the window title and header. the rust peer does not exchange
profile or avatar data yet; its profile tab deliberately stays unavailable rather than showing
pretend data.

## porting this to electron

replace `shell.rs` with:
1. an electron main-process IPC handler that forwards `haruspex_call` requests to `PeerBridge::call`.
2. an `on_change` callback that sends `changed_event()` to the active renderer.
3. one window that loads the webview and has a narrowly scoped preload.
4. persistent instance data-directory selection outside the webview.
5. no feature-specific IPC handlers; keep the single generic bridge.

replace `shell.ts` with:
1. a preload-provided channel whose `call` uses `ipcRenderer.invoke`.
2. an `onEvent` listener for the `haruspex_event` payload.
3. an unsubscribe function that removes the IPC listener.
4. the same `Channel` type passed to `createRemoteBootstrap`.
5. no electron imports in the shared panel or app view.
