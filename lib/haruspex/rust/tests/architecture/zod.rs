//! types deriving `ZodSchema` carry no container `rename_all`. remove the rule by deleting
//! this file and its `mod` line.

use std::path::Path;

use syn::visit::{self, Visit};
use syn::Attribute;

use super::scan::{parse, relative, rust_files};

// zod_gen_derive 1.3.0 ignores a container `#[serde(rename_all = ...)]`, so a
// derived schema would silently disagree with the wire. spell each rename per
// field or per variant instead.
#[derive(Default)]
struct ZodRenameVisitor {
    found: Vec<String>,
}

impl ZodRenameVisitor {
    fn check(&mut self, ident: &syn::Ident, attrs: &[Attribute]) {
        let derives_zod = attrs.iter().any(|attr| {
            attr.path().is_ident("derive")
                && matches!(&attr.meta, syn::Meta::List(list)
                    if list.tokens.to_string().split([',', ' ', ':']).any(|t| t == "ZodSchema"))
        });
        let renames_all = attrs.iter().any(|attr| {
            attr.path().is_ident("serde")
                && matches!(&attr.meta, syn::Meta::List(list)
                    if list.tokens.to_string().contains("rename_all"))
        });
        if derives_zod && renames_all {
            self.found.push(ident.to_string());
        }
    }
}

impl<'ast> Visit<'ast> for ZodRenameVisitor {
    fn visit_item_struct(&mut self, node: &'ast syn::ItemStruct) {
        self.check(&node.ident, &node.attrs);
        visit::visit_item_struct(self, node);
    }

    fn visit_item_enum(&mut self, node: &'ast syn::ItemEnum) {
        self.check(&node.ident, &node.attrs);
        visit::visit_item_enum(self, node);
    }
}

fn zod_container_renames(file: &syn::File) -> Vec<String> {
    let mut visitor = ZodRenameVisitor::default();
    visitor.visit_file(file);
    visitor.found
}

#[test]
fn zod_schema_types_have_no_container_rename_all() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let found: Vec<String> = rust_files(&src)
        .into_iter()
        .flat_map(|path| {
            let rel = relative(&path, &src);
            zod_container_renames(&parse(&path))
                .into_iter()
                .map(move |ident| format!("{rel}: {ident}"))
        })
        .collect();
    assert!(
        found.is_empty(),
        "ZodSchema types with a container rename_all (use per-field renames): {found:?}"
    );
}

#[test]
fn zod_rename_rules_self_checks() {
    let bad: syn::File = syn::parse_str(
        "#[derive(Serialize, zod_gen_derive::ZodSchema)]\n#[serde(rename_all = \"camelCase\")]\nstruct A { a_b: u8 }",
    )
    .unwrap();
    assert_eq!(zod_container_renames(&bad), vec!["A".to_string()]);
    let ok: syn::File = syn::parse_str(
        "#[derive(Serialize, ZodSchema)]\nstruct A { #[serde(rename = \"aB\")] a_b: u8 }\n#[derive(Serialize)]\n#[serde(rename_all = \"camelCase\")]\nstruct B { a_b: u8 }\n#[derive(NotZodSchema)]\n#[serde(rename_all = \"camelCase\")]\nstruct C;",
    )
    .unwrap();
    assert!(zod_container_renames(&ok).is_empty());
}
