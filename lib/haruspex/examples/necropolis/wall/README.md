# the wall

run the necropolis web app and open `?wall` for the local-only demo. pointer and keyboard painting
change only the current tab. choose a color with the shared accent picker; its no-accent choice
paints black. right-click or Control/Command-click paints black, including when dragging.
the local reset controls clear to black or restore the logo.
the outlined cell follows the pointer or keyboard selection without changing the board.

`board.ts` contains the pure board, sequence and generation rules and the snapshot codec.
`Wall` accepts a board, an `onPaint(x, y, color)` callback and an optional `onReset(image)` callback.
`demo.tsx` still supplies local callbacks. `haruspex.rs` declares the app actions and provides a
Rust authority; `haruspex.ts` provides typed integration seams. the cast host seeds a separate
persistent wall ACL and identity store, but it does not yet connect the authority to app data.
the seeded single-peer bridge still creates an in-memory authority with no grants. neither path
is a live wall or an admission mechanism. grant and group writers share the authority's commit
lock; the caller's supplied role is never trusted. app status awaits STATUS-APP.

`ops.json` is checked by both board implementations against every cell after each accepted
operation. the authority assigns sequences, checks live effective access and rejects stale
generations; it does not yet broadcast or persist the board.

the authority can commit a paint batch atomically. `PaintBatcher` coalesces repeated cells in the
same generation, sends at most 512 cells per batch, and permits one batch every eight seconds:
at most eight frames per minute, leaving two of the app-data cap of ten for other traffic.
the separate device budget is 20 frames per minute. this does not reserve capacity against other
apps or device traffic. the batcher is not connected to the local demo or transport yet.

packed snapshots use base64 over three RGB bytes per cell, plus the generation and maximum
authority sequence. this retains custom picker colors and makes the color payload 16,384 bytes.
on unpacking, every cell receives that sequence; subsequent authority deltas must be newer.
the packed codec is not connected to transport or resynchronization yet.

`node lib/haruspex/examples/necropolis/wall/generate-logo.mjs` regenerates `logo.json` from the
source asset using the PNG decoder already installed through `qrcode`. it samples cell centers
and composites transparency over black. only the small JSON fixture ships in the demo.

`node --test lib/haruspex/examples/necropolis/wall/*.test.ts` runs the model and input tests.
demo-specific text is kept in `messages.ts` until the app has its own localization catalog.
