#!/usr/bin/env bash
# fails if a migration that shipped in the latest release was edited, renamed
# or deleted. sqlx stores a checksum of every applied migration, so changing
# one (even a comment) stops the app from starting on existing databases.
# migrations added since the last release may still be edited freely.
#
# usage: scripts/check-migrations-immutable.sh [base-ref]
# base-ref defaults to the newest release tag.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

base="${1:-$(git describe --tags --abbrev=0 --match 'v[0-9]*' 2>/dev/null || true)}"
if [ -z "$base" ]; then
  echo "no release tag found; nothing to compare against"
  exit 0
fi

# for the main database the files are migrations/NNN_*.sql; haruspex and
# reliquary keep their own migrations next to their crates.
changed="$(git diff --name-status --diff-filter=MDR "$base"...HEAD -- \
  'migrations/[0-9]*.sql' \
  'lib/haruspex/rust/migrations/*.sql' \
  'lib/reliquary/rust/migrations/*.sql')"

if [ -n "$changed" ]; then
  echo "::error::migrations released in $base were modified:"
  echo "$changed"
  echo
  echo "never edit an applied migration. add a new numbered migration instead."
  echo "see cli/tests/README.md for the repair procedure if one already shipped."
  exit 1
fi

echo "no released migrations were modified since $base"
