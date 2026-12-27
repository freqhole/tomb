use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use syn::visit::{self, Visit};
use syn::{Attribute, Item, ItemMod, ItemUse, UseTree, Visibility};

const COMPOSITION_ROOTS: &[&str] = &[];
const MAX_FILES_PER_DIRECTORY: usize = 10;
const DIR_BASELINE: &[(&str, usize)] = &[("record", 11)];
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
const BASELINE: &[(&str, &str, &str)] = &[
    (
        "peer/bootstrap/sqlite.rs",
        "devices::sqlite",
        "bootstrap assembles the on-disk device store",
    ),
    (
        "peer/bootstrap/sqlite.rs",
        "peer::avatar::sqlite",
        "bootstrap assembles the on-disk avatar store",
    ),
    (
        "peer/bootstrap/sqlite.rs",
        "sqlite",
        "bootstrap opens the configured store paths",
    ),
    (
        "knock/sqlite/admin.rs",
        "account::sqlite",
        "the accept workflow reads the account row through the account adapter",
    ),
    (
        "knock/sqlite/admin.rs",
        "device::sqlite",
        "the accept workflow links the device through the device adapter's helpers",
    ),
    (
        "invite/sqlite/admin.rs",
        "account::sqlite",
        "the invite workflow reads the account row through the account adapter",
    ),
    (
        "invite/sqlite/admin.rs",
        "device::sqlite",
        "the invite workflow builds a device store from the adapter",
    ),
    (
        "credential/manage.rs",
        "credential::sqlite",
        "credential management builds the concrete sqlite credential store",
    ),
    (
        "registration/sqlite/accounts.rs",
        "account::sqlite",
        "registration builds the concrete sqlite account store",
    ),
    (
        "registration/sqlite/accounts.rs",
        "identity::sqlite",
        "registration builds the concrete sqlite identity store",
    ),
    (
        "registration/identity.rs",
        "identity::sqlite",
        "identity-only registration builds the concrete sqlite identity store",
    ),
    (
        "registration/mod.rs",
        "registration::sqlite",
        "the registration facade re-exports `sqlite::accounts` to keep the public `registration::accounts` path",
    ),
    (
        "social/mod.rs",
        "social::store::sqlite",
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
        "registration/sqlite/mod.rs",
        "credential::sqlite",
        "adapter to adapter: one transaction across credential, identity and invite tables",
    ),
    (
        "registration/sqlite/mod.rs",
        "identity::sqlite",
        "adapter to adapter: one transaction across credential, identity and invite tables",
    ),
    (
        "registration/sqlite/mod.rs",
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

fn relative(path: &Path, base: &Path) -> String {
    path.strip_prefix(base)
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/")
}

// a test file by name: `tests.rs`, `*_tests.rs`, or any file under a `tests/` directory
fn is_test_file(rel: &str) -> bool {
    let (dirs, name) = rel.rsplit_once('/').unwrap_or(("", rel));
    name == "tests.rs" || name.ends_with("_tests.rs") || dirs.split('/').any(|d| d == "tests")
}

fn is_cfg_test(attrs: &[Attribute]) -> bool {
    attrs.iter().any(|a| {
        a.path().is_ident("cfg") && a.parse_args::<syn::Ident>().is_ok_and(|arg| arg == "test")
    })
}

fn path_attr(attrs: &[Attribute]) -> Option<String> {
    attrs.iter().find(|a| a.path().is_ident("path")).map(|a| {
        let syn::Meta::NameValue(nv) = &a.meta else {
            panic!("malformed #[path] attribute");
        };
        let syn::Expr::Lit(syn::ExprLit {
            lit: syn::Lit::Str(s),
            ..
        }) = &nv.value
        else {
            panic!("malformed #[path] attribute");
        };
        s.value()
    })
}

// maps every file reachable from lib.rs to the module it is declared as, so a file attached
// with `#[path]` resolves to its declared module rather than to its location on disk
fn declared_modules(src: &Path) -> BTreeMap<PathBuf, Vec<String>> {
    fn load(
        file: PathBuf,
        module: Vec<String>,
        mod_rs: bool,
        out: &mut BTreeMap<PathBuf, Vec<String>>,
    ) {
        let parsed = parse(&file);
        let dir = file.parent().unwrap().to_path_buf();
        let children = if mod_rs {
            dir.clone()
        } else {
            dir.join(file.file_stem().unwrap())
        };
        declare(&parsed.items, &module, &dir, &children, out);
        out.insert(file, module);
    }
    fn declare(
        items: &[Item],
        module: &[String],
        path_base: &Path,
        children: &Path,
        out: &mut BTreeMap<PathBuf, Vec<String>>,
    ) {
        for item in items {
            let Item::Mod(m) = item else { continue };
            let name = m.ident.to_string();
            let mut child = module.to_vec();
            child.push(name.clone());
            match (&m.content, path_attr(&m.attrs)) {
                (Some((_, items)), _) => {
                    let dir = children.join(&name);
                    declare(items, &child, &dir, &dir, out);
                }
                (None, Some(path)) => load(path_base.join(path), child, true, out),
                (None, None) => {
                    let file = children.join(format!("{name}.rs"));
                    if file.exists() {
                        load(file, child, false, out);
                    } else {
                        load(children.join(&name).join("mod.rs"), child, true, out);
                    }
                }
            }
        }
    }
    let mut out = BTreeMap::new();
    load(src.join("lib.rs"), Vec::new(), true, &mut out);
    out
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
    let violations = peer_world_boundaries();
    assert!(
        violations.is_empty(),
        "peer/world boundary violations:\n{}",
        violations.join("\n")
    );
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

fn directory_counts() -> BTreeMap<String, usize> {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut counts = BTreeMap::new();
    for path in rust_files(&src) {
        let rel = relative(&path, &src);
        if !is_test_file(&rel) {
            let dir = rel.rsplit_once('/').map_or("", |(dir, _)| dir);
            *counts.entry(dir.to_owned()).or_insert(0) += 1;
        }
    }
    counts
}

#[test]
fn files_per_directory() {
    let counts = directory_counts();
    let baseline: BTreeMap<&str, usize> = DIR_BASELINE.iter().copied().collect();
    assert_eq!(
        baseline.len(),
        DIR_BASELINE.len(),
        "duplicate directory baseline entries"
    );
    let over: Vec<_> = counts
        .iter()
        .filter(|(dir, count)| {
            **count
                > baseline
                    .get(dir.as_str())
                    .copied()
                    .unwrap_or(MAX_FILES_PER_DIRECTORY)
        })
        .map(|(dir, count)| format!("src/{dir}: {count}"))
        .collect();
    assert!(
        over.is_empty(),
        "directories over their file limit: {over:?}"
    );
    let stale: Vec<_> = baseline
        .keys()
        .filter(|dir| counts.get(**dir).copied().unwrap_or(0) <= MAX_FILES_PER_DIRECTORY)
        .collect();
    assert!(
        stale.is_empty(),
        "stale directory baseline entries: {stale:?}"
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

/// the code of a file with line comments dropped, so prose never trips the plaintext rules.
fn code_only(source: &str) -> String {
    source
        .lines()
        .map(|line| line.split_once("//").map_or(line, |(code, _)| code))
        .collect::<Vec<_>>()
        .join("\n")
}

/// the plaintext-chat-path findings for one file: `rel` is relative to `src/`.
fn plaintext_chat_findings(rel: &str, source: &str) -> Vec<String> {
    let code = code_only(source);
    let mut found = Vec::new();
    let sealers = ["peer/core/chat/seal.rs", "peer/core/chat/records.rs"];
    // these tests supply fake sealed bytes to exercise facade delivery and persona responses.
    let outbox_fixture =
        rel == "peer/core/outbox/tests.rs" || rel == "testing/peer/persona_tests.rs";
    if code.contains("Ciphertext::from_sealed(") && !sealers.contains(&rel) && !outbox_fixture {
        found.push(format!(
            "{rel}: wraps bytes as ciphertext outside the seal port"
        ));
    }
    if code.contains("Ciphertext(") && rel != "peer/core/chat/mod.rs" {
        found.push(format!("{rel}: builds a Ciphertext directly"));
    }
    // per function: chat content serialized next to a carrier call must be sealed in between.
    for (index, body) in code.split("fn ").enumerate().skip(1) {
        let plain = ["ChatContent {", "serde_json::to_vec("]
            .iter()
            .filter_map(|marker| body.find(marker))
            .min();
        if let (Some(plain), Some(deliver)) = (plain, body.find(".deliver(")) {
            let sealed = body[plain..].find(".seal(").map(|at| at + plain);
            if !sealed.is_some_and(|at| at < deliver) {
                found.push(format!(
                    "{rel}: fn #{index} carries chat content it did not seal"
                ));
            }
        }
    }
    if rel.starts_with("peer/core/chat/") && !is_test_file(rel) {
        if code.contains("transport") || code.contains("relay") {
            found.push(format!("{rel}: chat reaches a transport or relay directly"));
        }
        if let Some(at) = code.find("OutboxDraft {") {
            let draft = &code[at..];
            let draft = &draft[..draft.find('}').unwrap_or(draft.len())];
            if draft.contains("text") {
                found.push(format!("{rel}: the chat outbox draft mentions the text"));
            }
        }
    }
    found
}

#[test]
fn no_plaintext_chat_path() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut found = Vec::new();
    for path in rust_files(&src) {
        let rel = relative(&path, &src);
        found.extend(plaintext_chat_findings(
            &rel,
            &fs::read_to_string(&path).unwrap(),
        ));
    }
    let envelope = parse(&src.join("peer/core/chat/mod.rs"))
        .items
        .into_iter()
        .find_map(|item| match item {
            Item::Struct(item) if item.ident == "ChatCarrierEnvelope" => Some(item),
            _ => None,
        })
        .expect("ChatCarrierEnvelope is defined in peer/core/chat/mod.rs");
    let fields: Vec<(String, String)> = envelope
        .fields
        .iter()
        .map(|field| {
            let ty = match &field.ty {
                syn::Type::Path(ty) => ty.path.segments.last().unwrap().ident.to_string(),
                _ => String::new(),
            };
            (field.ident.as_ref().unwrap().to_string(), ty)
        })
        .collect();
    let expected = [
        ("to", "PeerKey"),
        ("device", "String"),
        ("out", "u64"),
        ("sealed", "Ciphertext"),
    ];
    assert_eq!(
        fields,
        expected.map(|(name, ty)| (name.to_owned(), ty.to_owned())),
        "a chat carrier envelope holds routing and ciphertext only"
    );
    assert!(found.is_empty(), "plaintext chat path: {found:#?}");
}

#[test]
fn plaintext_chat_rules_self_checks() {
    let sealed = "fn carry() { let c = to_vec(&ChatContent { v: 1 }); let s = port.seal(&c); carrier.deliver(&s); }";
    assert!(plaintext_chat_findings("peer/core/chat/send.rs", sealed).is_empty());
    let bypass = "fn carry() { let c = serde_json::to_vec(&x); carrier.deliver(&Ciphertext::from_sealed(c)); }";
    assert_eq!(
        plaintext_chat_findings("peer/core/chat/send.rs", bypass).len(),
        2
    );
    let late = "fn carry() { let c = ChatContent { v: 1 }; carrier.deliver(&c); port.seal(&c); }";
    assert_eq!(plaintext_chat_findings("testing/x.rs", late).len(), 1);
    let draft = "fn send() { OutboxDraft { payload_ref: text } }";
    assert_eq!(
        plaintext_chat_findings("peer/core/chat/send.rs", draft).len(),
        1
    );
    let prose = "// Ciphertext::from_sealed( relay transport\nfn ok() {}";
    assert!(plaintext_chat_findings("peer/core/chat/mod.rs", prose).is_empty());
    let fixture = "fn fixture() { Ciphertext::from_sealed(bytes) }";
    assert!(plaintext_chat_findings("peer/core/outbox/tests.rs", fixture).is_empty());
    assert_eq!(
        plaintext_chat_findings("peer/core/other/tests.rs", fixture).len(),
        1
    );
    assert_eq!(
        plaintext_chat_findings("peer/core/outbox/tests.rs", late).len(),
        1
    );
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
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    assert_eq!(
        declared_modules(&src)[&src.join("knock/conformance/races/decisions/tests.rs")],
        ["knock", "conformance", "races", "decisions"]
    );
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
    assert!(is_test_file("knock/sqlite_tests.rs"));
    assert!(is_test_file("social/policy/tests/defaults.rs"));
    assert!(is_test_file("tests.rs"));
    assert!(!is_test_file("knock/sqlite.rs"));
    assert!(in_sqlite_module("knock/sqlite/admin.rs"));
    assert!(in_sqlite_module("sqlite/mod.rs"));
    assert!(!in_sqlite_module("knock/sqlite_reconciliation.rs"));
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
