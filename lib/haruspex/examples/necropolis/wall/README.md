# the wall

**haruspex integration: read `haruspex.ts` and `haruspex.rs` only.**

`app.tsx` is the page: a toolbar (wall name, role badge, the controls the role allows, share and
the account slot) over the board. `wall.tsx` is the canvas only; without `onPaint` it is
read-only. `local.ts` backs `?wall=viewer|member|admin` with a local-only wall whose painting
changes only the current tab. choose a color with the shared accent picker; its no-accent choice
paints black. right-click or Control/Command-click paints black, including when dragging.
the reset controls clear to black or restore the logo.
the outlined cell follows the pointer or keyboard selection without changing the board.

`board.ts` contains the pure board, sequence and generation rules and the snapshot codec.
`client.ts` contains the app's client state, optimistic batching and resynchronization;
`authority.rs` contains its operation and board-state rules. `actions.rs` contains cast paint
argument rules, `live.rs` encodes requests and snapshots, and `link.ts` formats and reads wall
links. the two integration files declare the app scopes, bind app-data peers, recheck effective
access at commit, resolve ACL identities, and expose the status, share and knock seams. the host
seeds a persistent wall ACL and identity store. the title is saved in the authority's app
metadata before it is published; board state remains in memory. title, grant and group
writers share the authority's commit lock; the caller's supplied role is never trusted. a
configured owner or host-seeded cast identity can establish friendship with the app peer; other
visitors need the existing friend/admission flow.

`ops.json` is checked by both board implementations against every cell after each accepted
operation. the authority assigns sequences, checks live effective access and rejects stale
generations and broadcasts snapshots and deltas. the live path passes authenticated loopback
tests; browser-to-host network verification remains outstanding.

the authority can commit a paint batch atomically. `PaintBatcher` coalesces repeated cells in the
same generation, sends at most 512 cells per batch, and permits one batch every eight seconds:
at most eight frames per minute, leaving two of the app-data cap of ten for other traffic.
the separate device budget is 20 frames per minute. this does not reserve capacity against other
apps or device traffic.

packed snapshots use base64 over three RGB bytes per cell, plus the generation, image seed and
maximum authority sequence. this retains custom picker colors and makes the color payload 16,384
bytes. on unpacking, every cell receives that sequence; subsequent authority deltas must be newer.
`transport.json` records the app-data request, snapshot and delta shapes. its `$blackColors`
marker expands to the indicated number of `A` characters. a client that misses a delta requests
a new snapshot.

`node lib/haruspex/examples/necropolis/wall/generate-logo.mjs` regenerates `logo.json` and
`luma.json` from the source assets using the PNG decoder already installed through `qrcode`. it
samples cell centers; only the small JSON files ship in the app. the authority chooses a random
seed when it initializes the wall and on each reset. both board implementations use the seed and
the checked-in luminance grid to derive the same two- or three-stop gradient; snapshots preserve
the seed for reconnecting clients. black resets remain black.

`node --test lib/haruspex/examples/necropolis/wall/*.test.ts` runs the model and input tests.
app text is kept in `messages.ts` until the app has its own localization catalog.
