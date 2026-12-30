# hello pwa

the first launch shows the first-run flow and creates no identity until you choose a name and
confirm. after creation, the app opens straight into the panel on reload. the identity, midden
key and social state persist in IndexedDB; friend requests, profile details, presence, settings
and your copyable peer key are the ready-made haruspex panel. chat and file delivery are not
part of this example.

the first visit requests browser protection against storage eviction. the browser decides whether
to prompt or grant it; if refused, the app still uses IndexedDB and does not ask again on reload.

run `make pwa` for a persistent first-run app. to start fresh again, clear this site's data in
your browser settings.

## run two instances and become friends

start one instance with `make pwa`, then start another with `make pwa PORT=5176`. open
`http://127.0.0.1:5173` and `http://127.0.0.1:5176` in separate browser profiles. browser
storage is isolated by origin, so each port creates and retains its own identity.

in the profile tab on the first instance, copy its peer key. in the friends tab on the second,
choose add friend and enter that key; accept the incoming request in the requests tab. repeat
from the second instance to make the friendship mutual. both peers then share online presence
with friends by default.
