use super::*;

#[test]
fn embedded_catalog_formats_shared_messages() {
    let asset = Translations::get("en-US/haruspex.ftl").expect("embedded catalog");
    assert!(matches!(asset.data, std::borrow::Cow::Borrowed(_)));
    let loader = language_loader("en-US").unwrap();
    assert_eq!(fl!(&loader, "auth-sign-in"), "sign in");
    assert!(fl!(&loader, "example-lychgate-ready", port = "4177").contains("4177"));
    let count = fl!(&loader, "group-member-count", count = 2);
    assert!(count.contains('2') && count.contains("members"));
}

#[test]
fn invalid_locale_is_an_explicit_error() {
    assert!(language_loader("not a locale").is_err());
}
