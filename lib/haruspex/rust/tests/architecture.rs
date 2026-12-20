use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use syn::visit::{self, Visit};
use syn::{Item, ItemMod, ItemUse, UseTree, Visibility};

const COMPOSITION_ROOTS: &[&str] = &[];
const BASELINE: &[(&str, &str, &str)] = &[
    (
        "account/admin.rs",
        "account::sqlite",
        "the admin workflow runs its sql in one transaction through the adapter's `*_on` helpers",
    ),
    (
        "knock/admin.rs",
        "knock::sqlite",
        "the accept workflow uses the knock adapter's transaction helpers",
    ),
    (
        "knock/admin.rs",
        "account::sqlite",
        "the accept workflow reads the account row through the account adapter",
    ),
    (
        "knock/admin.rs",
        "device::sqlite",
        "the accept workflow links the device through the device adapter's helpers",
    ),
    (
        "invite/admin.rs",
        "invite::sqlite",
        "the invite workflow uses the invite adapter's transaction helpers",
    ),
    (
        "invite/admin.rs",
        "account::sqlite",
        "the invite workflow reads the account row through the account adapter",
    ),
    (
        "invite/admin.rs",
        "device::sqlite",
        "the invite workflow builds a device store from the adapter",
    ),
    (
        "group/admin.rs",
        "group::sqlite",
        "the group workflow uses the group adapter's transaction helpers",
    ),
    (
        "credential/manage.rs",
        "credential::sqlite",
        "credential management builds the concrete sqlite credential store",
    ),
    (
        "registration/accounts.rs",
        "account::sqlite",
        "registration builds the concrete sqlite account store",
    ),
    (
        "registration/accounts.rs",
        "identity::sqlite",
        "registration builds the concrete sqlite identity store",
    ),
    (
        "registration/identity.rs",
        "identity::sqlite",
        "identity-only registration builds the concrete sqlite identity store",
    ),
    (
        "social/mod.rs",
        "social::sqlite",
        "the social facade exposes the concrete sqlite store as its adapter assembly boundary",
    ),
    (
        "webauthn/passkey.rs",
        "account::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "auth::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "challenge::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "credential::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "device::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "identity::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "invite::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "webauthn/passkey.rs",
        "registration::sqlite",
        "the passkey ceremony wires concrete sqlite stores (a composition root in practice)",
    ),
    (
        "auth/sqlite.rs",
        "account::sqlite",
        "adapter to adapter: the api key lookup reuses the account row query",
    ),
    (
        "device/sqlite.rs",
        "account::sqlite",
        "adapter to adapter: allowing a device reuses the account row query",
    ),
    (
        "device/sqlite.rs",
        "identity::sqlite",
        "adapter to adapter: allowing a device adds the device through the identity adapter",
    ),
    (
        "registration/sqlite.rs",
        "credential::sqlite",
        "adapter to adapter: one transaction across credential, identity and invite tables",
    ),
    (
        "registration/sqlite.rs",
        "identity::sqlite",
        "adapter to adapter: one transaction across credential, identity and invite tables",
    ),
    (
        "registration/sqlite.rs",
        "invite::sqlite",
        "adapter to adapter: one transaction across credential, identity and invite tables",
    ),
];

fn rust_files(dir: &Path) -> Vec<PathBuf> {
    fn walk(dir: &Path, files: &mut Vec<PathBuf>) {
        if !dir.exists() {
            return;
        }
        for entry in fs::read_dir(dir).unwrap_or_else(|e| panic!("{}: {e}", dir.display())) {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, files);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                files.push(path);
            }
        }
    }
    let mut files = Vec::new();
    walk(dir, &mut files);
    files.sort();
    files
}

fn parse(path: &Path) -> syn::File {
    let source = fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    syn::parse_file(&source).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn module_path(rel: &str) -> Vec<String> {
    let mut parts: Vec<_> = rel.split('/').map(str::to_owned).collect();
    let last = parts.pop().unwrap();
    let stem = last.strip_suffix(".rs").unwrap();
    if stem != "mod" && stem != "lib" {
        parts.push(stem.to_owned());
    }
    parts
}

fn flatten(tree: &UseTree, prefix: &[String], out: &mut Vec<Vec<String>>) {
    match tree {
        UseTree::Path(p) => {
            let mut prefix = prefix.to_vec();
            prefix.push(p.ident.to_string());
            flatten(&p.tree, &prefix, out);
        }
        UseTree::Name(n) => {
            let mut leaf = prefix.to_vec();
            if n.ident != "self" || leaf.is_empty() {
                leaf.push(n.ident.to_string());
            }
            out.push(leaf);
        }
        UseTree::Rename(n) => {
            let mut leaf = prefix.to_vec();
            if n.ident != "self" || leaf.is_empty() {
                leaf.push(n.ident.to_string());
            }
            out.push(leaf);
        }
        UseTree::Glob(_) => {
            let mut leaf = prefix.to_vec();
            leaf.push("*".into());
            out.push(leaf);
        }
        UseTree::Group(g) => {
            for tree in &g.items {
                flatten(tree, prefix, out);
            }
        }
    }
}

fn adapter(path: &[String], module: &[String]) -> Option<String> {
    let first = path.first()?.as_str();
    let (mut resolved, mut i) = match first {
        "crate" => (Vec::new(), 1),
        "self" => (module.to_vec(), 1),
        "super" => (module.to_vec(), 0),
        "sqlite" | "testing" => (module.to_vec(), 0),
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
        if self.skip_test_modules
            && node.attrs.iter().any(|a| {
                a.path().is_ident("cfg")
                    && a.parse_args::<syn::Ident>().is_ok_and(|arg| arg == "test")
            })
        {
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

fn imports(file: &syn::File, rel: &str, skip_test_modules: bool) -> ImportVisitor {
    let mut visitor = ImportVisitor {
        module: module_path(rel),
        skip_test_modules,
        adapters: BTreeSet::new(),
        apps: BTreeSet::new(),
    };
    visitor.visit_file(file);
    visitor
}

fn adapter_pairs() -> BTreeSet<(String, String)> {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut pairs = BTreeSet::new();
    for path in rust_files(&src) {
        if path.file_name().is_some_and(|name| name == "tests.rs") {
            continue;
        }
        let rel = path
            .strip_prefix(&src)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        if rel == "lib.rs"
            || rel.starts_with("testing/")
            || rel.starts_with("sqlite/")
            || COMPOSITION_ROOTS.contains(&rel.as_str())
        {
            continue;
        }
        for key in imports(&parse(&path), &rel, true).adapters {
            pairs.insert((rel.clone(), key));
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
            let rel = path
                .strip_prefix(&base)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            for app in imports(&parse(&path), &rel, false).apps {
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

fn surface(source: &str) -> Result<Vec<String>, String> {
    let file = syn::parse_file(source).map_err(|e| format!("parse error: {e}"))?;
    let mut entries = Vec::new();
    for item in file.items {
        let (kind, name) = match item {
            Item::Use(item) if matches!(item.vis, Visibility::Public(_)) => {
                fn exports(tree: &UseTree, out: &mut Vec<String>) -> Result<(), String> {
                    match tree {
                        UseTree::Path(p) => exports(&p.tree, out)?,
                        UseTree::Name(n) => out.push(format!("use {}", n.ident)),
                        UseTree::Rename(n) => out.push(format!("use {}", n.rename)),
                        UseTree::Glob(_) => return Err("public glob reexport".into()),
                        UseTree::Group(g) => {
                            for tree in &g.items {
                                exports(tree, out)?;
                            }
                        }
                    }
                    Ok(())
                }
                exports(&item.tree, &mut entries)?;
                continue;
            }
            Item::Mod(i) if matches!(i.vis, Visibility::Public(_)) => ("mod", i.ident.to_string()),
            Item::Fn(i) if matches!(i.vis, Visibility::Public(_)) => {
                ("fn", i.sig.ident.to_string())
            }
            Item::Struct(i) if matches!(i.vis, Visibility::Public(_)) => {
                ("struct", i.ident.to_string())
            }
            Item::Enum(i) if matches!(i.vis, Visibility::Public(_)) => {
                ("enum", i.ident.to_string())
            }
            Item::Trait(i) if matches!(i.vis, Visibility::Public(_)) => {
                ("trait", i.ident.to_string())
            }
            Item::Const(i) if matches!(i.vis, Visibility::Public(_)) => {
                ("const", i.ident.to_string())
            }
            Item::Static(i) if matches!(i.vis, Visibility::Public(_)) => {
                ("static", i.ident.to_string())
            }
            Item::Type(i) if matches!(i.vis, Visibility::Public(_)) => {
                ("type", i.ident.to_string())
            }
            _ => continue,
        };
        entries.push(format!("{kind} {name}"));
    }
    entries.sort();
    Ok(entries)
}

fn check_surface(dir_exists: bool, list: Option<&str>, mod_rs: Option<&str>) -> Result<(), String> {
    match (dir_exists, list, mod_rs) {
        (false, None, _) => Ok(()),
        (false, Some(_), _) => Err("list exists without module".into()),
        (true, _, None) => Err("module has no mod.rs".into()),
        (true, list, Some(source)) => {
            let expected = surface(source)?;
            let Some(list) = list else {
                return Err(format!(
                    "module has no list; expected:\n{}",
                    expected.join("\n")
                ));
            };
            let actual: Vec<_> = list
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty() && !line.starts_with('#'))
                .map(str::to_owned)
                .collect();
            if actual != expected {
                return Err(format!(
                    "surface mismatch; expected:\n{}",
                    expected.join("\n")
                ));
            }
            Ok(())
        }
    }
}

#[test]
fn public_surface_snapshots_match() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    for module in ["inbox", "knock", "record", "social"] {
        let dir = root.join("src").join(module);
        let list_path = root
            .join("tests/public_surface")
            .join(format!("{module}.txt"));
        let mod_path = dir.join("mod.rs");
        let list = if list_path.exists() {
            Some(fs::read_to_string(&list_path).unwrap())
        } else {
            None
        };
        let source = if mod_path.exists() {
            Some(fs::read_to_string(&mod_path).unwrap())
        } else {
            None
        };
        check_surface(dir.exists(), list.as_deref(), source.as_deref())
            .unwrap_or_else(|e| panic!("{module}: {e}"));
    }
}

#[test]
fn scanner_self_checks() {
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
    let actual = imports(&file, "knock/admin.rs", true).adapters;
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
        imports(&file, "knock/mod.rs", true).adapters,
        BTreeSet::from(["sqlite".to_owned()])
    );
    let file =
        syn::parse_file("#[cfg(test)] mod tests { use skein::Thing; extern crate cli; }").unwrap();
    assert_eq!(
        imports(&file, "lib.rs", false).apps,
        BTreeSet::from(["cli".to_owned(), "skein::Thing".to_owned()])
    );
}

#[test]
fn surface_rules_self_checks() {
    assert!(check_surface(false, None, None).is_ok());
    assert!(check_surface(false, Some("fn a"), None).is_err());
    assert!(check_surface(true, None, Some("pub fn a() {}"))
        .unwrap_err()
        .contains("fn a"));
    assert!(check_surface(true, Some("fn a"), Some("pub fn a() {}")).is_ok());
    assert!(check_surface(true, Some("fn a"), Some("pub fn a() {} pub fn b() {}")).is_err());
    assert!(check_surface(
        true,
        Some("fn a"),
        Some("pub fn a() {} pub(crate) fn b() {} fn c() {}")
    )
    .is_ok());
    let source = "pub use thing::{A, B as C, inner::{D, self as E}};";
    assert_eq!(
        surface(source).unwrap(),
        ["use A", "use C", "use D", "use E"]
    );
    assert!(surface("pub use thing::*;").is_err());
    assert!(check_surface(true, Some("use C\nuse A\nuse D\nuse E"), Some(source)).is_err());
}
