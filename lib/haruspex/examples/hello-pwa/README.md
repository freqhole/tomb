# hello pwa

the app opens a browser-persisted midden identity, runs the peer over its live iroh transport,
and keeps social state in IndexedDB. friend requests, profile details, presence, settings and
your copyable peer key are the ready-made haruspex panel; chat and file delivery are not part
of this example.

## run two instances and become friends

start one instance with `make pwa`, then start another with `make pwa PORT=5176`. open
`http://127.0.0.1:5173` and `http://127.0.0.1:5176` in separate browser profiles. browser
storage is isolated by origin, so each port creates and retains its own identity.

in the profile tab on the first instance, copy its peer key. in the friends tab on the second,
choose add friend and enter that key; accept the incoming request in the requests tab. repeat
from the second instance to make the friendship mutual. both peers then share online presence
with friends by default.
