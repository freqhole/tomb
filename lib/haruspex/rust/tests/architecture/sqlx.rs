//! sqlx and rusqlite appear only in sqlite modules (plus a reviewed baseline). remove the
//! rule by deleting this file and its `mod` line.

use std::collections::BTreeSet;
use std::path::Path;

use syn::visit::{self, Visit};
use syn::{Attribute, Item, ItemUse};

use super::scan::{flatten, is_cfg_test, is_test_file, parse, relative, rust_files};

const SQLX_BASELINE: &[(&str, &str)] = &[
    (
        "error.rs",
        "`StoreError::Database` carries the driver error for every store trait",
    ),
    (
        "webauthn/passkey.rs",
        "the passkey service holds a pool and builds its sqlite stores (a composition root)",
    ),
];

fn names_driver(text: &str) -> bool {
    text.split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .any(|word| word == "sqlx" || word == "rusqlite")
}

// finds `sqlx` or `rusqlite` in a use, path, attribute or macro, skipping `#[cfg(test)]` items
#[derive(Default)]
struct SqlxVisitor {
    found: bool,
}

impl<'ast> Visit<'ast> for SqlxVisitor {
    fn visit_item(&mut self, node: &'ast Item) {
        let attrs: &[Attribute] = match node {
            Item::Const(i) => &i.attrs,
            Item::Enum(i) => &i.attrs,
            Item::Fn(i) => &i.attrs,
            Item::Impl(i) => &i.attrs,
            Item::Macro(i) => &i.attrs,
            Item::Mod(i) => &i.attrs,
            Item::Static(i) => &i.attrs,
            Item::Struct(i) => &i.attrs,
            Item::Trait(i) => &i.attrs,
            Item::Type(i) => &i.attrs,
            Item::Use(i) => &i.attrs,
            _ => &[],
        };
        if !is_cfg_test(attrs) {
            visit::visit_item(self, node);
        }
    }

    fn visit_impl_item_fn(&mut self, node: &'ast syn::ImplItemFn) {
        if !is_cfg_test(&node.attrs) {
            visit::visit_impl_item_fn(self, node);
        }
    }

    fn visit_item_use(&mut self, node: &'ast ItemUse) {
        let mut leaves = Vec::new();
        flatten(&node.tree, &[], &mut leaves);
        self.found |= leaves.iter().flatten().any(|s| names_driver(s));
        visit::visit_item_use(self, node);
    }

    fn visit_path(&mut self, node: &'ast syn::Path) {
        self.found |= node
            .segments
            .iter()
            .any(|s| names_driver(&s.ident.to_string()));
        visit::visit_path(self, node);
    }

    fn visit_attribute(&mut self, node: &'ast Attribute) {
        if let syn::Meta::List(list) = &node.meta {
            self.found |= names_driver(&list.tokens.to_string());
        }
        visit::visit_attribute(self, node);
    }

    fn visit_macro(&mut self, node: &'ast syn::Macro) {
        self.found |= names_driver(&node.tokens.to_string());
        visit::visit_macro(self, node);
    }
}

fn names_sqlx(file: &syn::File) -> bool {
    let mut visitor = SqlxVisitor::default();
    visitor.visit_file(file);
    visitor.found
}

fn in_sqlite_module(rel: &str) -> bool {
    rel == "sqlite.rs"
        || rel.ends_with("/sqlite.rs")
        || rel.starts_with("sqlite/")
        || rel.contains("/sqlite/")
        || rel.starts_with("testing/")
}

#[test]
fn sqlx_only_in_sqlite_modules() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let found: BTreeSet<String> = rust_files(&src)
        .into_iter()
        .filter_map(|path| {
            let rel = relative(&path, &src);
            (!is_test_file(&rel) && !in_sqlite_module(&rel) && names_sqlx(&parse(&path)))
                .then_some(rel)
        })
        .collect();
    let baseline: BTreeSet<String> = SQLX_BASELINE.iter().map(|(f, _)| (*f).into()).collect();
    assert_eq!(
        baseline.len(),
        SQLX_BASELINE.len(),
        "duplicate sqlx baseline entries"
    );
    let new: Vec<_> = found.difference(&baseline).collect();
    assert!(new.is_empty(), "sqlx outside sqlite modules: {new:?}");
    let stale: Vec<_> = baseline.difference(&found).collect();
    assert!(stale.is_empty(), "stale sqlx baseline entries: {stale:?}");
}

#[test]
fn sqlx_rules_self_checks() {
    for source in [
        "use sqlx::SqlitePool;",
        "fn f(e: sqlx::Error) {}",
        "#[derive(sqlx::FromRow)] struct Row;",
        "fn f() { sqlx::query!(\"select 1\"); }",
        "fn f() { vec![rusqlite::Connection::open_in_memory()]; }",
    ] {
        assert!(names_sqlx(&syn::parse_file(source).unwrap()), "{source}");
    }
    for source in [
        "#[cfg(test)] mod tests { use sqlx::SqlitePool; }",
        "#[cfg(test)] fn f(e: sqlx::Error) {}",
        "impl A { #[cfg(test)] fn f(e: sqlx::Error) {} }",
        "use crate::sqlite::Store;",
    ] {
        assert!(!names_sqlx(&syn::parse_file(source).unwrap()), "{source}");
    }
    assert!(in_sqlite_module("knock/sqlite/admin.rs"));
    assert!(in_sqlite_module("sqlite/mod.rs"));
    assert!(!in_sqlite_module("knock/sqlite_reconciliation.rs"));
}
