# haruspex dev commands

DATABASE_URL ?= sqlite:$(CURDIR)/haruspex.db

.PHONY: www-dev www-build schemas schemas-check
www-dev:
	cd ts && npm run dev:www

www-build:
	cd ts && npm run build:www

schemas:
	cargo run --manifest-path rust/Cargo.toml --bin schema-codegen -- generate

schemas-check:
	cargo run --manifest-path rust/Cargo.toml --bin schema-codegen -- check

.PHONY: db-setup
db-setup: db-migrate

.PHONY: db-migrate
db-migrate:
	@command -v sqlx >/dev/null 2>&1 || cargo install sqlx-cli --no-default-features --features sqlite,rustls --locked
	DATABASE_URL=$(DATABASE_URL) sqlx database create
	DATABASE_URL=$(DATABASE_URL) sqlx migrate run --source rust/migrations

.PHONY: test
test:
	cargo test --workspace

.PHONY: fmt
fmt:
	cargo fmt --all

.PHONY: seal-fixtures
seal-fixtures:
	SEAL_WRITE_FIXTURES=1 cargo test -p haruspex --features test-utils,seal seal::tests::manager

.PHONY: clippy
clippy:
	cargo clippy --workspace --all-targets -- -D warnings
