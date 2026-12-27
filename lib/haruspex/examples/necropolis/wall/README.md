# the wall

run the necropolis web app and open `?wall` for the local-only demo. pointer and keyboard painting
change only the current tab. choose a color with the shared accent picker; its no-accent choice
paints black. right-click or Control/Command-click paints black, including when dragging.
the local reset controls clear to black or restore the logo.
the outlined cell follows the pointer or keyboard selection without changing the board.

`board.ts` contains the pure board, sequence and generation rules and the snapshot codec.
`Wall` accepts a board, an `onPaint(x, y, color)` callback and an optional `onReset(image)` callback.
`demo.tsx` still supplies local callbacks. `haruspex.rs` declares the app actions and provides a
Rust authority; `haruspex.ts` provides typed integration seams. both await APP-DATA-1, and status
awaits STATUS-APP. the cli creates a separate in-memory ACL store with no grants: it is not a
live wall or an admission mechanism. the future host must bind authenticated device identities,
the real resource grants, and one shared commit lock for all grant and group writers before
exposing the authority; the caller's supplied role is never trusted.

`ops.json` is checked by both board implementations against every cell after each accepted
operation. the authority assigns sequences, checks live effective access and rejects stale
generations; it does not yet broadcast or persist the board.

`node lib/haruspex/examples/necropolis/wall/generate-logo.mjs` regenerates `logo.json` from the
source asset using the PNG decoder already installed through `qrcode`. it samples cell centers
and composites transparency over black. only the small JSON fixture ships in the demo.

`node --test lib/haruspex/examples/necropolis/wall/*.test.ts` runs the model and input tests.
demo-specific text is kept in `messages.ts` until the app has its own localization catalog.
