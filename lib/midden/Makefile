# midden WASM build commands

# LLVM paths (homebrew on macOS; fall back to system toolchain elsewhere)
LLVM_CC := clang
LLVM_AR := llvm-ar

ifneq (,$(wildcard /opt/homebrew/opt/llvm/bin/clang))
LLVM_CC := /opt/homebrew/opt/llvm/bin/clang
endif

ifneq (,$(wildcard /opt/homebrew/opt/llvm/bin/llvm-ar))
LLVM_AR := /opt/homebrew/opt/llvm/bin/llvm-ar
endif

# keep dev builds out of the checked-in pkg/ consumed by Vite and Pages.
.PHONY: build
build:
	CC=$(LLVM_CC) AR=$(LLVM_AR) wasm-pack build --dev --weak-refs --reference-types -t bundler --out-dir target/pkg-dev . --locked

# stage the generated files together and check the raw asset before updating pkg/.
# preserve the bundler entry point's __wasm export without enabling debug glue.
.PHONY: build-release build-release-npm
build-release-npm: WASM_SCOPE := --scope freqhole
build-release build-release-npm:
	set -eu; \
	stage=target/pkg-release-$$$$; \
	mkdir -p target; mkdir "$$stage"; \
	trap 'rm -rf "$$stage"' EXIT; \
	CC=$(LLVM_CC) AR=$(LLVM_AR) wasm-pack build --release --weak-refs --reference-types -t bundler --out-dir "$$stage" $(WASM_SCOPE) . --locked; \
	$(call check_wasm_size,$$stage/midden_bg.wasm); \
	if ! grep -qw __wasm "$$stage/midden.js"; then \
		printf '%s\n' 'export { wasm as __wasm }' >> "$$stage/midden.js"; \
	fi; \
	rm -f "$$stage/.gitignore"; \
	mkdir -p pkg; \
	cp -R "$$stage/." pkg/

# Cloudflare Pages limits individual assets; check uncompressed bytes, not gzip.
define check_wasm_size
bytes=$$(wc -c < "$(1)"); \
cap=$$((25 * 1024 * 1024)); \
printf '%s: %d bytes (must be < %d)\n' "$(1)" "$$bytes" "$$cap"; \
test "$$bytes" -lt "$$cap"
endef

WASM_PATH ?= pkg/midden_bg.wasm
.PHONY: check-wasm-size
check-wasm-size:
	@set -eu; $(call check_wasm_size,$(WASM_PATH))

# Clean build artifacts
.PHONY: clean
clean:
	rm -rf pkg target

# fast CI check of the checked-in asset and wasm32 compilation, without running
# wasm-pack or wasm-bindgen. needs the homebrew LLVM clang/llvm-ar on
# macOS for crates with a C build script (e.g. ring, via iroh's tls stack).
.PHONY: check-wasm
check-wasm: check-wasm-size
	CC=$(LLVM_CC) AR=$(LLVM_AR) cargo check --target wasm32-unknown-unknown
