//! adapter boundaries: modules reach a storage or transport adapter (`sqlite`, `testing`, ...)
//! only from inside it or through a reviewed baseline entry, and the crate never imports an
//! app crate. remove the rule by deleting this file, `adapters/` and its `mod` line.

mod baseline;

use std::collections::BTreeSet;

use std::path::Path;

use syn::visit::{self, Visit};
use syn::{ItemMod, ItemUse};

use super::scan::{
    declared_modules, flatten, is_cfg_test, is_test_file, module_path, parse, relative, rust_files,
};
use baseline::BASELINE;

const COMPOSITION_ROOTS: &[&str] = &[];

// a bare leading segment is a relative path when it names a child module file,
// so `store::sqlite` in social/mod.rs resolves while `sqlx::sqlite` does not
fn is_child_module(module: &[String], name: &str) -> bool {
    let dir = module.iter().fold(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        |dir, m| dir.join(m),
    );
    dir.join(format!("{name}.rs")).is_file() || dir.join(name).join("mod.rs").is_file()
}

fn adapter(path: &[String], module: &[String]) -> Option<String> {
    let first = path.first()?.as_str();
    let (mut resolved, mut i) = match first {
        "crate" => (Vec::new(), 1),
        "self" => (module.to_vec(), 1),
        "super" => (module.to_vec(), 0),
        "sqlite" | "testing" => (module.to_vec(), 0),
        _ if is_child_module(module, first) => (module.to_vec(), 0),
        _ => return None,
    };
    while path.get(i).is_some_and(|p| p == "super") {
        resolved.pop()?;
        i += 1;
    }
    for segment in &path[i..] {
        resolved.push(segment.clone());
        if segment == "sqlite" || segment == "testing" {
            return Some(resolved.join("::"));
        }
    }
    None
}

struct ImportVisitor {
    module: Vec<String>,
    skip_test_modules: bool,
    adapters: BTreeSet<String>,
    apps: BTreeSet<String>,
}

impl<'ast> Visit<'ast> for ImportVisitor {
    fn visit_item_mod(&mut self, node: &'ast ItemMod) {
        if self.skip_test_modules && is_cfg_test(&node.attrs) {
            return;
        }
        self.module.push(node.ident.to_string());
        visit::visit_item_mod(self, node);
        self.module.pop();
    }

    fn visit_item_use(&mut self, node: &'ast ItemUse) {
        let mut leaves = Vec::new();
        flatten(&node.tree, &[], &mut leaves);
        for path in leaves {
            if let Some(key) = adapter(&path, &self.module) {
                self.adapters.insert(key);
            }
            if path.first().is_some_and(|p| is_app(p)) {
                self.apps.insert(path.join("::"));
            }
        }
        visit::visit_item_use(self, node);
    }

    fn visit_item_extern_crate(&mut self, node: &'ast syn::ItemExternCrate) {
        let name = node.ident.to_string();
        if is_app(&name) {
            self.apps.insert(name);
        }
    }
}

fn is_app(name: &str) -> bool {
    matches!(name, "grimoire" | "skein" | "tumulus" | "cli")
}

fn imports(file: &syn::File, module: Vec<String>, skip_test_modules: bool) -> ImportVisitor {
    let mut visitor = ImportVisitor {
        module,
        skip_test_modules,
        adapters: BTreeSet::new(),
        apps: BTreeSet::new(),
    };
    visitor.visit_file(file);
    visitor
}

// an importer whose own module lies inside the adapter is part of that adapter
fn inside(module: &[String], key: &str) -> bool {
    let key: Vec<_> = key.split("::").collect();
    module.len() >= key.len() && module.iter().zip(&key).all(|(m, k)| m == k)
}

fn adapter_pairs() -> BTreeSet<(String, String)> {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let declared = declared_modules(&src);
    let mut pairs = BTreeSet::new();
    for path in rust_files(&src) {
        let rel = relative(&path, &src);
        if is_test_file(&rel) {
            continue;
        }
        if rel == "lib.rs"
            || rel.starts_with("testing/")
            || rel.starts_with("sqlite/")
            || COMPOSITION_ROOTS.contains(&rel.as_str())
        {
            continue;
        }
        let module = declared
            .get(&path)
            .cloned()
            .unwrap_or_else(|| module_path(&rel));
        for key in imports(&parse(&path), module.clone(), true).adapters {
            if !inside(&module, &key) {
                pairs.insert((rel.clone(), key));
            }
        }
    }
    pairs
}

fn baseline_pairs() -> BTreeSet<(String, String)> {
    BASELINE
        .iter()
        .map(|(file, key, _)| ((*file).into(), (*key).into()))
        .collect()
}

#[test]
fn no_new_adapter_imports() {
    let pairs = adapter_pairs();
    let baseline = baseline_pairs();
    let new: Vec<_> = pairs
        .difference(&baseline)
        .map(|(f, k)| format!("({f:?}, {k:?}, \"reason\"),"))
        .collect();
    assert!(new.is_empty(), "new adapter imports:\n{}", new.join("\n"));
}

#[test]
fn baseline_has_no_stale_entries() {
    let pairs = adapter_pairs();
    let baseline = baseline_pairs();
    assert_eq!(baseline.len(), BASELINE.len(), "duplicate baseline entries");
    let stale: Vec<_> = baseline.difference(&pairs).collect();
    assert!(stale.is_empty(), "stale baseline entries: {stale:?}");
}

#[test]
fn no_app_crate_imports() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut violations = Vec::new();
    for dir in ["src", "tests", "examples"] {
        let base = root.join(dir);
        for path in rust_files(&base) {
            let rel = relative(&path, &base);
            for app in imports(&parse(&path), module_path(&rel), false).apps {
                violations.push(format!("{dir}/{rel}: {app}"));
            }
        }
    }
    assert!(
        violations.is_empty(),
        "app crate imports:\n{}",
        violations.join("\n")
    );
}

#[test]
fn adapter_rules_self_checks() {
    let source = r#"
        use crate::{knock::sqlite::{self, Store as S, *}, account::testing::Fixture};
        use super::sqlite::Store;
        use self::sqlite::Store;
        use sqlite::Store;
        use sqlx::sqlite::SqlitePool;
        fn run() { use crate::device::sqlite::Store; }
        #[cfg(test)] mod tests { use crate::ignored::sqlite::Store; }
        #[cfg(any(test, feature = "x"))] mod other { use crate::included::sqlite::Store; }
    "#;
    let file = syn::parse_file(source).unwrap();
    let actual = imports(&file, module_path("knock/admin.rs"), true).adapters;
    let expected: BTreeSet<_> = [
        "account::testing",
        "device::sqlite",
        "included::sqlite",
        "knock::admin::sqlite",
        "knock::sqlite",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    assert_eq!(actual, expected);
    let file = syn::parse_file("use super::sqlite::Store;").unwrap();
    assert_eq!(
        imports(&file, module_path("knock/mod.rs"), true).adapters,
        BTreeSet::from(["sqlite".to_owned()])
    );
    let file =
        syn::parse_file("#[cfg(test)] mod tests { use skein::Thing; extern crate cli; }").unwrap();
    assert_eq!(
        imports(&file, module_path("lib.rs"), false).apps,
        BTreeSet::from(["cli".to_owned(), "skein::Thing".to_owned()])
    );
    let module = module_path("knock/sqlite/tests.rs");
    assert!(inside(&module, "knock::sqlite"));
    assert!(!inside(&module, "sqlite"));
    assert!(!inside(
        &module_path("knock/sqlite_tests.rs"),
        "knock::sqlite"
    ));
}
