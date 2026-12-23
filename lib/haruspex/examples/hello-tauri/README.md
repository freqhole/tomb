# hello-tauri

the tauri shell hosts one persistent haruspex peer behind the generic bridge. each `NAME` gets
its own data directory and iroh key; the webview uses the shared social panel and theme.

build the webview with `npm run build`. from the repository root, launch the two dev instances:
`make -C lib/haruspex/examples tauri NAME=nancy` and
`make -C lib/haruspex/examples tauri NAME=sluggo`. they reuse one vite dev server.

the rust peer does not exchange profile or avatar data yet. its profile tab deliberately stays
unavailable; it is not populated with pretend profile data.

## porting this to electron: replace `shell.rs` with ... and `shell.ts` with ...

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
4. the same `Channel` type passed to `createRemotePeer`.
5. no electron imports in the shared panel or app view.
