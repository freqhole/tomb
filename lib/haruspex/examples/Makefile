.DEFAULT_GOAL := help

PWA_PORT ?= $(if $(PORT),$(PORT),5173)
NECROPOLIS_PORT ?= $(if $(PORT),$(PORT),5173)
BRIDGE_PORT ?= 7357
NAME ?=
CAST ?=
OWNER ?=
INSTANCE_NAME = $(if $(NAME),$(NAME),default)
CLI_COMMAND ?= help
TAURI_DATA = $(if $(DATA),$(abspath $(DATA)),$(CURDIR)/hello-tauri/.data/$(INSTANCE_NAME))
CLI_DATA = $(if $(DATA),$(abspath $(DATA)),$(CURDIR)/hello-cli/.data/$(INSTANCE_NAME))
RUST_LOG ?= warn,haruspex=info
export RUST_LOG

.PHONY: help install seal-wasm smoke pwa check-data tauri cli tauri-bin clean-data necropolis necropolis-tauri necropolis-cli necropolis-hub necropolis-cast-reset necropolis-rust necropolis-help check-necropolis-name

help:
	@printf '%s\n' \
		'hello haruspex examples:' \
		'  make install                 install the two frontend dependency sets' \
		'  make smoke                   run the opt-in Rust bridge and networked smoke tests' \
		'  make pwa [PORT=5173]         start hello-pwa (use another port for a second identity)' \
		'  make tauri [NAME=default] [DATA=dir] [PORT=5174]  start hello-tauri' \
		'  make cli [CLI_COMMAND=whoami]         run one hello-cli command' \
		'  make necropolis [NAME=sluggo]         start the web app as you, or as a seeded cast member' \
		'  make necropolis-tauri [NAME=nancy]    start the desktop app as you, or as a cast member' \
		'  make necropolis-cli                    host everyone and print friend links' \
		'  make necropolis-hub [HUB_APP=necropolis-hub]  run a relay hub for one app, apart from any host' \
		'  make necropolis-cast-reset            remove the hosted cast data only' \
		'  make necropolis-help                  show necropolis run modes' \
		'  make tauri-bin               build the Tauri release app' \
		'  make clean-data [NAME=name]  remove new Tauri/CLI instance data'

install:
	npm --prefix hello-pwa install
	npm --prefix hello-tauri install
	npm --prefix necropolis/web install
	npm --prefix necropolis/shell install

seal-wasm:
	cd ../ts && npm run build:seal-wasm

smoke:
	npm --prefix ../ts run test:live-invite-bridge
	npm --prefix ../ts run test:cross-runtime-smoke
	npm --prefix ../ts run test:example-smoke

pwa: seal-wasm
	npm --prefix hello-pwa run dev -- --port $(PWA_PORT) --bypass-lock

check-data:
	@case "$(INSTANCE_NAME)" in ''|*[!A-Za-z0-9_-]*) echo "use a safe NAME directory label" >&2; exit 2;; esac
	@if [ -n "$(DATA)" ] && { [ -L "$(abspath $(DATA))" ] || { [ -e "$(abspath $(DATA))" ] && [ ! -d "$(abspath $(DATA))" ]; }; }; then \
		echo "DATA must be a non-symlink directory path" >&2; exit 2; \
	fi

tauri: check-data
	@printf 'RUST_LOG=%s\n' "$(RUST_LOG)"
	@port="$(PORT)"; \
	if [ -z "$$port" ]; then \
		port=$$(node -e 'const server = require("node:net").createServer(); server.on("error", error => { if (error.code !== "EADDRINUSE") throw error; server.listen(0, "127.0.0.1"); }); server.on("listening", () => { console.log(server.address().port); server.close(); }); server.listen(5174, "127.0.0.1");') || exit 1; \
	fi; \
	case "$$port" in ''|*[!0-9]*) echo "PORT must be a port number" >&2; exit 2;; esac; \
	if ! { [ "$$port" -ge 1 ] && [ "$$port" -le 65535 ]; }; then echo "PORT must be between 1 and 65535" >&2; exit 2; fi; \
	cd hello-tauri && cargo tauri dev --config "{\"build\":{\"devUrl\":\"http://localhost:$$port\",\"beforeDevCommand\":{\"script\":\"./node_modules/.bin/vite --host 127.0.0.1 --strictPort --port $$port --bypass-lock\",\"cwd\":\"..\"}}}" -- -- --name "$(INSTANCE_NAME)" --data-dir "$(TAURI_DATA)"

cli: check-data
	@printf 'RUST_LOG=%s\n' "$(RUST_LOG)"
	cd hello-cli && cargo run -- --instance "$(INSTANCE_NAME)" --data-dir "$(CLI_DATA)" $(CLI_COMMAND)

check-necropolis-name:
	@case "$(NAME)" in ''|[a-z]*) ;; *) echo "NAME must start with a lowercase letter" >&2; exit 2;; esac
	@case "$(NAME)" in *[!a-z0-9-]*) echo "NAME may contain only lowercase letters, digits, and hyphens" >&2; exit 2;; esac

necropolis: check-necropolis-name seal-wasm
	VITE_NECROPOLIS_NAME="$(NAME)" npm --prefix necropolis/web run dev -- --port "$(NECROPOLIS_PORT)" --bypass-lock

necropolis-tauri: check-necropolis-name
	cd necropolis/shell && cargo tauri dev -- -- $(if $(NAME),--name "$(NAME)",--data-dir "$(CURDIR)/necropolis/.data/tauri")

necropolis-cli:
	cargo run --manifest-path necropolis/cli/Cargo.toml -- cast-links $(if $(CAST),--cast "$(CAST)") $(if $(OWNER),--owner "$(OWNER)")

necropolis-hub:
	cargo run --manifest-path necropolis/cli/Cargo.toml -- relay-hub $(if $(HUB_APP),--app "$(HUB_APP)") $(if $(HUB_DATA),--data "$(HUB_DATA)") $(if $(OWNER),--owner "$(OWNER)")

necropolis-cast-reset:
	@if [ -L necropolis ] || [ -L necropolis/.data ] || [ -L necropolis/.data/cast ]; then \
		echo "refusing to reset a symlinked cast path" >&2; exit 2; \
	fi
	rm -rf necropolis/.data/cast

necropolis-rust: check-necropolis-name seal-wasm
	cargo build --manifest-path necropolis/cli/Cargo.toml
	@token=$$(openssl rand -hex 16); \
	cargo run --manifest-path necropolis/cli/Cargo.toml -- $(NAME) --serve-bridge "$(BRIDGE_PORT)" --token "$$token" & cli=$$!; \
	trap 'kill $$cli' EXIT INT TERM; \
	printf 'open http://127.0.0.1:%s/?bridge=http://127.0.0.1:%s&token=%s\n' "$(NECROPOLIS_PORT)" "$(BRIDGE_PORT)" "$$token"; \
	npm --prefix necropolis/web run dev -- --port "$(NECROPOLIS_PORT)" --bypass-lock

necropolis-help:
	@printf '%s\n' \
		'necropolis cast examples:' \
		'  make necropolis [NAME=sluggo] [PORT=5173] start the web app' \
		'  make necropolis-tauri [NAME=nancy]        start the desktop app' \
		'  make necropolis-cli                     host everyone, print friend links, write .data/cast/links.json' \
		'    optional: CAST=nancy,sluggo limits the cast; OWNER=key1,key2 enables owner commands' \
		'    OWNER=any opens bot commands for this run only (local testing)' \
		'  make necropolis-cast-reset                remove hosted cast data after stopping the CLI' \
		'  make necropolis-hub [HUB_APP=necropolis-hub] [HUB_DATA=dir] [OWNER=key]  run a relay hub; another HUB_APP or HUB_DATA starts a second hub' \
		'  make necropolis-rust [NAME=nancy]         start the web app on the rust peer [BRIDGE_PORT=7357]' \
		'  without NAME the web and desktop apps run as your own persisted identity (first-run setup)' \
		'  NAME selects a seeded cast member that runs in memory; without it the rust bridge starts a fresh identity, removed on ctrl-c'

tauri-bin:
	cd hello-tauri && cargo tauri build --no-bundle

clean-data:
	@set -eu; \
	if [ -n "$(DATA)" ]; then \
		if [ -L "$(abspath $(DATA))" ] || { [ -e "$(abspath $(DATA))" ] && [ ! -d "$(abspath $(DATA))" ]; }; then echo "DATA must be a non-symlink directory path" >&2; exit 2; fi; \
		rm -rf "$(abspath $(DATA))"; \
	elif [ -z "$(NAME)" ]; then \
		rm -rf hello-tauri/.data hello-cli/.data; \
	else \
		case "$(NAME)" in *[!A-Za-z0-9_-]*) echo "use a single safe name component" >&2; exit 2;; esac; \
		for app in hello-tauri hello-cli; do \
			root="$$app/.data"; \
			instance="$$root/$(NAME)"; \
			if [ -L "$$instance" ] || { [ -e "$$instance" ] && [ ! -d "$$instance" ]; }; then echo "refusing to remove an unsafe instance path: $$instance" >&2; exit 2; fi; \
			rm -rf "$$instance"; \
		done; \
	fi
