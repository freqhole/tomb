//! public-surface snapshots under `tests/public_surface/` match each module's `pub` items, and
//! the test world reaches the peer only through its public paths. remove the rule by deleting
//! this file and its `mod` line.

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use syn::visit::{self, Visit};
use syn::{Item, ItemMod, ItemUse, UseTree, Visibility};

use super::scan::{
    declared_modules, flatten, is_cfg_test, is_test_file, module_path, parse, relative, rust_files,
};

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

fn public_peer_path(src: &Path, path: &[String]) -> bool {
    if path.starts_with(&["core".into(), "seed_support".into()]) {
        return true;
    }
    if path.is_empty() {
        return false;
    }
    let mut directory = src.join("peer");
    for (index, segment) in path.iter().enumerate() {
        let module = if directory.join("mod.rs").is_file() {
            directory.join("mod.rs")
        } else {
            directory.with_extension("rs")
        };
        let source =
            fs::read_to_string(&module).unwrap_or_else(|e| panic!("{}: {e}", module.display()));
        let entries = surface(&source).unwrap();
        let Some(entry) = entries.iter().find(|entry| {
            entry
                .split_once(' ')
                .is_some_and(|(_, name)| name == segment)
        }) else {
            return false;
        };
        if !entry.starts_with("mod ") {
            return true;
        }
        if index + 1 == path.len() {
            // importing an entire module would conceal accesses through a local alias.
            return false;
        }
        directory.push(segment);
    }
    true
}

struct PeerWorldVisitor<'a> {
    src: &'a Path,
    module: Vec<String>,
    world: bool,
    violations: BTreeSet<String>,
}

impl PeerWorldVisitor<'_> {
    fn check(&mut self, path: Vec<String>) {
        let Some(first) = path.first().map(String::as_str) else {
            return;
        };
        let (mut resolved, mut index) = match first {
            "crate" => (Vec::new(), 1),
            "self" => (self.module.clone(), 1),
            "super" => (self.module.clone(), 0),
            _ => return,
        };
        while path.get(index).is_some_and(|part| part == "super") {
            if resolved.pop().is_none() {
                return;
            }
            index += 1;
        }
        resolved.extend_from_slice(&path[index..]);
        let invalid = if self.world {
            resolved.first().is_some_and(|part| part == "peer")
                && !public_peer_path(self.src, &resolved[1..])
        } else {
            resolved.first().is_some_and(|part| part == "testing")
                && (resolved.len() == 1
                    || resolved.get(1).is_some_and(|part| part == "world")
                    || resolved.iter().any(|part| part == "persona"))
        };
        if invalid {
            self.violations.insert(path.join("::"));
        }
    }
}

impl<'ast> Visit<'ast> for PeerWorldVisitor<'_> {
    fn visit_item_mod(&mut self, node: &'ast ItemMod) {
        if is_cfg_test(&node.attrs) {
            return;
        }
        self.module.push(node.ident.to_string());
        visit::visit_item_mod(self, node);
        self.module.pop();
    }

    fn visit_item_use(&mut self, node: &'ast ItemUse) {
        if is_cfg_test(&node.attrs) {
            return;
        }
        let mut paths = Vec::new();
        flatten(&node.tree, &[], &mut paths);
        for path in paths {
            if path == ["crate"] {
                self.violations.insert("crate".into());
            } else {
                self.check(path);
            }
        }
    }

    fn visit_path(&mut self, node: &'ast syn::Path) {
        self.check(node.segments.iter().map(|s| s.ident.to_string()).collect());
        visit::visit_path(self, node);
    }
}

fn peer_world_boundaries() -> Vec<String> {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let declared = declared_modules(&src);
    let mut violations = Vec::new();
    for (directory, world) in [("peer", false), ("testing/world", true)] {
        for path in rust_files(&src.join(directory)) {
            let rel = relative(&path, &src);
            if is_test_file(&rel) {
                continue;
            }
            let mut visitor = PeerWorldVisitor {
                src: &src,
                module: declared
                    .get(&path)
                    .cloned()
                    .unwrap_or_else(|| module_path(&rel)),
                world,
                violations: BTreeSet::new(),
            };
            visitor.visit_file(&parse(&path));
            violations.extend(
                visitor
                    .violations
                    .into_iter()
                    .map(|item| format!("{rel}: {item}")),
            );
        }
    }
    violations
}

// split out of `no_new_adapter_imports`; same assertion and message.
#[test]
fn peer_world_boundaries_hold() {
    let violations = peer_world_boundaries();
    assert!(
        violations.is_empty(),
        "peer/world boundary violations:\n{}",
        violations.join("\n")
    );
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
    for module in [
        "devices",
        "inbox",
        "knock",
        "lychgate_host",
        "peer",
        "record",
        "relay",
        "seal",
        "social",
    ] {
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

#[test]
fn peer_world_rules_self_checks() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut world = PeerWorldVisitor {
        src: &src,
        module: module_path("testing/world/cast.rs"),
        world: true,
        violations: BTreeSet::new(),
    };
    world.visit_file(
        &syn::parse_file(
            "use crate::peer::{Clock, bootstrap::Seed, core::seed_support::write_chat_read}; \
         fn f(_: crate::peer::core::shares::Private) {} \
         use crate::peer::bootstrap::runtime::Runtime;",
        )
        .unwrap(),
    );
    assert_eq!(
        world.violations,
        BTreeSet::from([
            "crate::peer::bootstrap::runtime::Runtime".into(),
            "crate::peer::core::shares::Private".into(),
        ])
    );
    assert!(public_peer_path(
        &src,
        &["avatar", "sqlite", "SqliteAvatarStore"].map(str::to_owned)
    ));
    assert!(!public_peer_path(
        &src,
        &["avatar", "hash"].map(str::to_owned)
    ));
    let mut peer = PeerWorldVisitor {
        src: &src,
        module: module_path("peer/bootstrap/runtime.rs"),
        world: false,
        violations: BTreeSet::new(),
    };
    peer.visit_file(
        &syn::parse_file(
            "use crate::testing::world::persona::CastPersona; \
         fn f(_: crate::testing::world::Seed) {} \
         #[cfg(test)] mod tests { use crate::testing::world; }",
        )
        .unwrap(),
    );
    assert_eq!(peer.violations.len(), 2);
}
