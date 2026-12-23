.DEFAULT_GOAL := help

PWA_PORT ?= $(if $(PORT),$(PORT),5173)
NAME ?=
TAURI_NAME ?= $(if $(NAME),$(NAME),nancy)
CLI_NAME ?= $(if $(NAME),$(NAME),rollo)
INSTANCE_NAME ?=
DATA_ROOT ?=
APP_ROOT ?=
RUST_LOG ?= warn,haruspex=debug,hello_cli=debug,hello_tauri=debug
export INSTANCE_NAME DATA_ROOT APP_ROOT NAME RUST_LOG

.PHONY: help install pwa haruspex check-instance tauri cli tauri-bin clean-data

help:
	@printf '%s\n' \
		'hello haruspex examples:' \
		'  make install                 install the two frontend dependency sets' \
		'  make pwa [PORT=5173]         start hello-pwa (use another port for a second identity)' \
		'  make haruspex                legacy alias for hello-pwa' \
		'  make tauri [NAME=nancy]      start hello-tauri (Vite on port 5174)' \
		'  make cli [NAME=rollo]        run the standalone hello-cli' \
		'  make tauri-bin               build the Tauri release app' \
		'  make clean-data [NAME=name]  remove new Tauri/CLI instance data'

install:
	npm --prefix hello-pwa install
	npm --prefix hello-tauri install

pwa:
	npm --prefix hello-pwa run dev -- --port $(PWA_PORT)

haruspex: pwa

check-instance:
	@set -eu; \
	case "$$INSTANCE_NAME" in ''|*[!A-Za-z0-9_-]*) echo "use a name containing only letters, numbers, underscores, or hyphens" >&2; exit 2;; esac; \
	root="$$DATA_ROOT"; instance="$$root/$$INSTANCE_NAME"; \
	if [ -L "$$APP_ROOT" ]; then echo "refusing to use a symlinked app directory" >&2; exit 2; fi; \
	if [ -e "$$APP_ROOT" ] && [ ! -d "$$APP_ROOT" ]; then echo "refusing to use a non-directory app path" >&2; exit 2; fi; \
	if [ -L "$$root" ]; then echo "refusing to use a symlinked data directory" >&2; exit 2; fi; \
	if [ -e "$$root" ] && [ ! -d "$$root" ]; then echo "refusing to use a non-directory data path" >&2; exit 2; fi; \
	if [ -L "$$instance" ]; then echo "refusing to use a symlinked instance directory" >&2; exit 2; fi; \
	if [ -e "$$instance" ] && [ ! -d "$$instance" ]; then echo "refusing to use a non-directory instance path" >&2; exit 2; fi

tauri: export INSTANCE_NAME = $(TAURI_NAME)
tauri: export DATA_ROOT = hello-tauri/.data
tauri: export APP_ROOT = hello-tauri
tauri: check-instance
	@printf 'RUST_LOG=%s (raise it with make tauri RUST_LOG=trace)\n' "$(RUST_LOG)"
	cd hello-tauri && cargo tauri dev -- -- --name "$(TAURI_NAME)" --data-dir "$(CURDIR)/hello-tauri/.data/$(TAURI_NAME)"

cli: export INSTANCE_NAME = $(CLI_NAME)
cli: export DATA_ROOT = hello-cli/.data
cli: export APP_ROOT = hello-cli
cli: check-instance
	@printf 'RUST_LOG=%s (raise it with make cli RUST_LOG=trace)\n' "$(RUST_LOG)"
	cd hello-cli && cargo run -- --display-name "$(CLI_NAME)" --name "$(CLI_NAME)" --data-dir "$(CURDIR)/hello-cli/.data/$(CLI_NAME)"

tauri-bin:
	cd hello-tauri && cargo tauri build --no-bundle

clean-data:
	@set -eu; \
	for app in hello-tauri hello-cli; do \
		if [ -L "$$app" ]; then echo "refusing to use a symlinked app directory: $$app" >&2; exit 2; fi; \
		if [ -e "$$app" ] && [ ! -d "$$app" ]; then echo "refusing to use a non-directory app path: $$app" >&2; exit 2; fi; \
		root="$$app/.data"; \
		if [ -L "$$root" ]; then echo "refusing to remove data through a symlink: $$root" >&2; exit 2; fi; \
		if [ -e "$$root" ] && [ ! -d "$$root" ]; then echo "refusing to remove a non-directory data path: $$root" >&2; exit 2; fi; \
	done; \
	if [ -z "$$NAME" ]; then \
		rm -rf hello-tauri/.data hello-cli/.data; \
	else \
		case "$$NAME" in *[!A-Za-z0-9_-]*) echo "use a single safe name component" >&2; exit 2;; esac; \
		for app in hello-tauri hello-cli; do \
			root="$$app/.data"; \
			instance="$$root/$$NAME"; \
			if [ -L "$$instance" ]; then echo "refusing to remove a symlinked instance directory: $$instance" >&2; exit 2; fi; \
			if [ -e "$$instance" ] && [ ! -d "$$instance" ]; then echo "refusing to remove a non-directory instance path: $$instance" >&2; exit 2; fi; \
			rm -rf "$$instance"; \
		done; \
	fi
