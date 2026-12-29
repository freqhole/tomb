//! source-scanning architecture rules for the haruspex crate. each rule family is one
//! module: add a rule by adding a file and a `mod` line, remove it by deleting both.
//! rule modules may use `scan` but never each other.

mod adapters;
mod directories;
mod plaintext;
mod scan;
mod sqlx;
mod surface;
mod zod;

#[cfg(test)]
mod logging {
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::Path;

    use syn::ext::IdentExt;
    use syn::parse::{ParseStream, Parser};
    use syn::{Ident, LitStr, Token};

    fn valid_code(code: &str) -> bool {
        fn part(value: &str) -> bool {
            !value.is_empty()
                && value.as_bytes()[0].is_ascii_lowercase()
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
        }
        code.contains('.') && code.split('.').all(part)
    }

    fn inspect(
        input: ParseStream<'_>,
        is_log: bool,
        codes: &mut Vec<String>,
        errors: &mut Vec<String>,
    ) -> syn::Result<()> {
        if is_log {
            let fork = input.fork();
            let code = (|| {
                let field: Ident = fork.call(Ident::parse_any)?;
                if field != "code" {
                    return Err(fork.error("code must be the first field"));
                }
                fork.parse::<Token![=]>()?;
                let code = fork.parse::<LitStr>()?;
                fork.parse::<Token![,]>()?;
                Ok::<_, syn::Error>(code)
            })();
            match code {
                Ok(code) if valid_code(&code.value()) => codes.push(code.value()),
                _ => errors
                    .push("warn/error needs a literal area.what code as its first field".into()),
            }
        }
        visit(input, codes, errors)
    }

    fn visit(
        input: ParseStream<'_>,
        codes: &mut Vec<String>,
        errors: &mut Vec<String>,
    ) -> syn::Result<()> {
        while !input.is_empty() {
            let mut is_log = false;
            if input.peek(Ident::peek_any) {
                let name = input.call(Ident::parse_any)?;
                if (name == "warn" || name == "error") && input.peek(Token![!]) {
                    input.parse::<Token![!]>()?;
                    is_log = true;
                }
            }
            if input.peek(syn::token::Paren) {
                let content;
                syn::parenthesized!(content in input);
                inspect(&content, is_log, codes, errors)?;
            } else if input.peek(syn::token::Brace) {
                let content;
                syn::braced!(content in input);
                inspect(&content, is_log, codes, errors)?;
            } else if input.peek(syn::token::Bracket) {
                let content;
                syn::bracketed!(content in input);
                inspect(&content, is_log, codes, errors)?;
            } else if is_log {
                errors.push("warn/error needs a delimited body".into());
            } else if !input.is_empty() && !input.peek(Ident::peek_any) {
                input.step(|cursor| {
                    cursor
                        .token_tree()
                        .map(|(_, next)| ((), next))
                        .ok_or_else(|| cursor.error("expected a token"))
                })?;
            }
        }
        Ok(())
    }

    fn check<'a>(sources: impl IntoIterator<Item = (&'a str, &'a str)>) -> Vec<String> {
        let mut seen = BTreeMap::new();
        let mut errors = Vec::new();
        for (path, source) in sources {
            let mut codes = Vec::new();
            let mut local = Vec::new();
            let parser = |input: ParseStream<'_>| visit(input, &mut codes, &mut local);
            if let Err(error) = parser.parse_str(source) {
                local.push(format!("could not scan tokens: {error}"));
            }
            errors.extend(local.into_iter().map(|error| format!("{path}: {error}")));
            for code in codes {
                if let Some(first) = seen.insert(code.clone(), path) {
                    errors.push(format!("{path}: duplicate code {code} (first in {first})"));
                }
            }
        }
        errors
    }

    #[test]
    fn warn_and_error_codes_are_unique() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let files = super::scan::rust_files(&src);
        let sources: Vec<_> = files
            .iter()
            .map(|path| {
                (
                    super::scan::relative(path, &src),
                    fs::read_to_string(path).unwrap(),
                )
            })
            .collect();
        let errors = check(
            sources
                .iter()
                .map(|(path, source)| (path.as_str(), source.as_str())),
        );
        assert!(errors.is_empty(), "logging code violations: {errors:#?}");
    }

    #[test]
    fn logging_guard_self_checks() {
        let valid = r#"outer! { tracing::warn!(code = "chat.refused", "refused"); }"#;
        assert!(check([("a", valid)]).is_empty());
        assert!(check([("a", r#"warn!(code = "chat.send.refused", "refused")"#)]).is_empty());
        assert_eq!(check([("a", "tracing::warn!(\"missing\")")]).len(), 1);
        assert_eq!(
            check([("a", r#"error!(code = "Chat.bad", "bad")"#)]).len(),
            1
        );
        assert_eq!(
            check([("a", r#"warn!(code = "chat.bad".to_string(), "bad")"#)]).len(),
            1
        );
        assert_eq!(
            check([("a", r#"outer! { warn ! [code = "chat.ok", "ok"] }"#)]).len(),
            0
        );
        assert_eq!(check([("a", valid), ("b", valid)]).len(), 1);
        assert!(check([("a", r#"let s = "warn!(not a call)"; // error!(no)"#)]).is_empty());
    }
}
