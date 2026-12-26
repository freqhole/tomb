#!/bin/sh
set -eu
set -m

examples=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
nancy_port=${NANCY_PORT:-5173}
sluggo_port=${SLUGGO_PORT:-5176}
nancy_web=
sluggo_web=
rollo_cli=

cleanup() {
  trap - EXIT INT TERM
  for process in "$nancy_web" "$sluggo_web" "$rollo_cli"; do
    [ -z "$process" ] || kill -TERM -- "-$process" 2>/dev/null || true
  done
  for process in "$nancy_web" "$sluggo_web" "$rollo_cli"; do
    [ -z "$process" ] || wait "$process" 2>/dev/null || true
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

make -C "$examples" necropolis NAME=nancy PORT="$nancy_port" &
nancy_web=$!
make -C "$examples" necropolis NAME=sluggo PORT="$sluggo_port" &
sluggo_web=$!
make -C "$examples" necropolis-cli NAME=rollo &
rollo_cli=$!

for process in "$nancy_web" "$sluggo_web" "$rollo_cli"; do
  sleep 1
  if ! kill -0 "$process" 2>/dev/null; then
    echo "a necropolis process failed to start" >&2
    exit 1
  fi
done

for url in "http://127.0.0.1:$nancy_port" "http://127.0.0.1:$sluggo_port"; do
  ready=
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
    if curl --fail --silent "$url/src/main.tsx" >/dev/null; then
      ready=yes
      break
    fi
    sleep 1
  done
  if [ -z "$ready" ]; then
    echo "web instance did not start: $url" >&2
    exit 1
  fi
done

if [ -e "$examples/necropolis/.data" ]; then
  echo "unexpected on-disk necropolis state" >&2
  exit 1
fi

printf '%s\n' \
  'open these two web instances in separate tabs:' \
  "  http://127.0.0.1:$nancy_port (nancy)" \
  "  http://127.0.0.1:$sluggo_port (sluggo)" \
  'the rollo cli prints its seeded friend and presence every three seconds.' \
  'check the friends panel and cli output for online peers when networking is available; press ctrl-c to stop.'
wait
