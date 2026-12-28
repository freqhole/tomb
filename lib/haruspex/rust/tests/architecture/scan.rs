//! shared scanning helpers for the rule modules; nothing rule-specific lives here.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use syn::{Attribute, Item, UseTree};

pub(super) fn rust_files(dir: &Path) -> Vec<PathBuf> {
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

pub(super) fn parse(path: &Path) -> syn::File {
    let source = fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    syn::parse_file(&source).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

pub(super) fn module_path(rel: &str) -> Vec<String> {
    let mut parts: Vec<_> = rel.split('/').map(str::to_owned).collect();
    let last = parts.pop().unwrap();
    let stem = last.strip_suffix(".rs").unwrap();
    if stem != "mod" && stem != "lib" {
        parts.push(stem.to_owned());
    }
    parts
}

pub(super) fn relative(path: &Path, base: &Path) -> String {
    path.strip_prefix(base)
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/")
}

// a test file by name: `tests.rs`, `*_tests.rs`, or any file under a `tests/` directory
pub(super) fn is_test_file(rel: &str) -> bool {
    let (dirs, name) = rel.rsplit_once('/').unwrap_or(("", rel));
    name == "tests.rs" || name.ends_with("_tests.rs") || dirs.split('/').any(|d| d == "tests")
}

pub(super) fn is_cfg_test(attrs: &[Attribute]) -> bool {
    attrs.iter().any(|a| {
        a.path().is_ident("cfg") && a.parse_args::<syn::Ident>().is_ok_and(|arg| arg == "test")
    })
}

pub(super) fn path_attr(attrs: &[Attribute]) -> Option<String> {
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
pub(super) fn declared_modules(src: &Path) -> BTreeMap<PathBuf, Vec<String>> {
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

pub(super) fn flatten(tree: &UseTree, prefix: &[String], out: &mut Vec<Vec<String>>) {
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

/// the code of a file with line comments dropped, so prose never trips the plaintext rules.
pub(super) fn code_only(source: &str) -> String {
    source
        .lines()
        .map(|line| line.split_once("//").map_or(line, |(code, _)| code))
        .collect::<Vec<_>>()
        .join("\n")
}

#[test]
fn scanner_self_checks() {
    assert!(is_test_file("knock/sqlite_tests.rs"));
    assert!(is_test_file("social/policy/tests/defaults.rs"));
    assert!(is_test_file("tests.rs"));
    assert!(!is_test_file("knock/sqlite.rs"));
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    assert_eq!(
        declared_modules(&src)[&src.join("knock/conformance/races/decisions/tests.rs")],
        ["knock", "conformance", "races", "decisions"]
    );
}
