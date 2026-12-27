# the wall

run the necropolis web app and open `?wall` for the local-only demo. pointer and keyboard painting
change only the current tab. choose a color with the shared accent picker; its no-accent choice
paints black. right-click or Control/Command-click paints black, including when dragging.
the local reset controls clear to black or restore the logo.
the outlined cell follows the pointer or keyboard selection without changing the board.

`board.ts` contains the pure board, sequence and generation rules and the snapshot codec.
`Wall` accepts a board, an `onPaint(x, y, color)` callback and an optional `onReset(image)` callback.
`demo.tsx` supplies local callbacks; replace them with `wall/haruspex.ts` after ACCESS-1-FINISH.
the authority must assign sequences, enforce access, reject old generations and publish accepted state. there is no peer,
storage or authorization integration in this slice.

`node lib/haruspex/examples/necropolis/wall/generate-logo.mjs` regenerates `logo.json` from the
source asset using the PNG decoder already installed through `qrcode`. it samples cell centers
and composites transparency over black. only the small JSON fixture ships in the demo.

`node --test lib/haruspex/examples/necropolis/wall/*.test.ts` runs the model and input tests.
demo-specific text is kept in `messages.ts` until the app has its own localization catalog.
