//! invite-code generation with caller-supplied words.

use rand::seq::IndexedRandom;
use rand::RngExt;
use thiserror::Error;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum InviteCodeGenerationError {
    #[error("wordlist is empty")]
    EmptyWordlist,
}

/// generate a code with `word_count` words and four digits at a random position.
/// words are sampled with replacement; callers must validate their wordlist
/// and choose a suitable length for their security policy.
pub fn generate_word_code(
    words: &[String],
    word_count: usize,
) -> Result<String, InviteCodeGenerationError> {
    if words.is_empty() {
        return Err(InviteCodeGenerationError::EmptyWordlist);
    }

    let mut rng = rand::rng();
    let mut parts: Vec<String> = (0..word_count)
        .map(|_| {
            words
                .choose(&mut rng)
                .expect("wordlist is not empty")
                .clone()
        })
        .collect();
    let digits = (0..4)
        .map(|_| rng.random_range(0..10).to_string())
        .collect();
    parts.insert(rng.random_range(0..=word_count), digits);
    Ok(parts.join("-"))
}

/// the shape of a generated code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeStyle {
    /// this many words plus a four digit segment, for codes people type or say.
    Words(usize),
    /// this many digits, for codes entered on a keypad.
    Numeric(usize),
}

/// generate a code in `style`. `words` is only read for `CodeStyle::Words`.
pub fn generate_code(
    style: CodeStyle,
    words: &[String],
) -> Result<String, InviteCodeGenerationError> {
    match style {
        CodeStyle::Words(count) => generate_word_code(words, count),
        CodeStyle::Numeric(digits) => Ok(generate_numeric_code(digits)),
    }
}

/// generate a numeric code without requiring a wordlist. callers choose the
/// length, including whether a short code is acceptable for their use case.
pub fn generate_numeric_code(digits: usize) -> String {
    let mut rng = rand::rng();
    (0..digits)
        .map(|_| rng.random_range(0..10).to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn word_code_uses_supplied_words_and_one_four_digit_segment() {
        let words = vec!["bat".to_string(), "pig".to_string()];
        let code = generate_word_code(&words, 4).unwrap();
        let parts: Vec<_> = code.split('-').collect();
        assert_eq!(parts.len(), 5);
        assert_eq!(
            parts
                .iter()
                .filter(|part| part.len() == 4 && part.bytes().all(|c| c.is_ascii_digit()))
                .count(),
            1
        );
        assert_eq!(
            parts
                .iter()
                .filter(|part| words.iter().any(|word| word == **part))
                .count(),
            4
        );
        assert_eq!(generate_word_code(&words, 0).unwrap().len(), 4);
        assert_eq!(
            generate_word_code(&[], 0),
            Err(InviteCodeGenerationError::EmptyWordlist)
        );
    }

    #[test]
    fn numeric_code_respects_requested_length() {
        assert_eq!(generate_numeric_code(0), "");
        let code = generate_numeric_code(6);
        assert_eq!(code.len(), 6);
        assert!(code.bytes().all(|byte| byte.is_ascii_digit()));
    }
}
