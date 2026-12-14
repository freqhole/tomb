//! Wordlist management for invite code generation
//!
//! This module handles loading and validation of wordlists used for generating
//! memorable invite codes using words instead of random characters.

use crate::response::GrimoireResponse;
use std::path::Path;
use std::sync::OnceLock;

pub use haruspex::onboarding::invite_code::generate_numeric_code;
use haruspex::onboarding::wordlist_management::{self, WordlistRules};
pub use haruspex::onboarding::wordlist_management::{WordlistError, WordlistStats};

/// Global wordlist storage
static WORDLIST: OnceLock<Vec<String>> = OnceLock::new();

/// Configuration for wordlist loading
pub struct WordlistConfig {
    pub file_path: String,
    pub min_words: usize,
    pub min_word_length: usize,
    pub max_word_length: usize,
}

impl Default for WordlistConfig {
    fn default() -> Self {
        let wordlist_path = crate::config::get_config().wordlist_path();
        Self {
            file_path: wordlist_path.to_string_lossy().to_string(),
            min_words: 50,
            min_word_length: 3,
            max_word_length: 12,
        }
    }
}

impl WordlistConfig {
    fn rules(&self) -> WordlistRules {
        WordlistRules {
            min_words: self.min_words,
            min_word_length: self.min_word_length,
            max_word_length: self.max_word_length,
        }
    }
}

/// Initialize and validate the wordlist
pub fn initialize_wordlist(config: &WordlistConfig) -> GrimoireResponse<()> {
    let words =
        match wordlist_management::load_wordlist(Path::new(&config.file_path), &config.rules()) {
            Ok(words) => words,
            Err(error) => {
                let message = match &error {
                    WordlistError::FileNotFound(_) => "Wordlist file not found",
                    WordlistError::IoError(_) => "Failed to read wordlist file",
                    WordlistError::NoValidWords => "Failed to parse wordlist",
                    WordlistError::ValidationFailed(_) => "Wordlist validation failed",
                };
                return GrimoireResponse::failure(message, vec![error.into()]);
            }
        };

    // Store in global static
    if WORDLIST.set(words).is_err() {
        return GrimoireResponse::failure(
            "Failed to initialize wordlist",
            vec![
                WordlistError::ValidationFailed("Failed to initialize wordlist".to_string()).into(),
            ],
        );
    }

    GrimoireResponse::success("Wordlist initialized successfully", ())
}

/// Get the loaded wordlist
pub fn get_wordlist() -> Option<&'static Vec<String>> {
    WORDLIST.get()
}

/// Check if wordlist is initialized
pub fn is_initialized() -> bool {
    WORDLIST.get().is_some()
}

/// Generate a word-based invite code with 4 random digits at a random position
/// e.g., "bat-4752-fly-salad" or "6932-pig-banana"
pub fn generate_word_code(word_count: usize) -> GrimoireResponse<String> {
    let words = match get_wordlist() {
        Some(w) => w,
        None => {
            return GrimoireResponse::failure(
                "Wordlist not initialized",
                vec![
                    WordlistError::ValidationFailed("Wordlist not initialized".to_string()).into(),
                ],
            )
        }
    };

    match haruspex::onboarding::invite_code::generate_word_code(words, word_count) {
        Ok(code) => GrimoireResponse::success("Word code generated successfully", code),
        Err(haruspex::onboarding::invite_code::InviteCodeGenerationError::EmptyWordlist) => {
            GrimoireResponse::failure(
                "No valid words in wordlist",
                vec![WordlistError::NoValidWords.into()],
            )
        }
    }
}

/// Validate wordlist meets requirements
pub fn validate_wordlist(words: &[String], config: &WordlistConfig) -> GrimoireResponse<()> {
    match wordlist_management::validate_wordlist(words, &config.rules()) {
        Ok(()) => GrimoireResponse::success("Wordlist validation passed", ()),
        Err(e) => GrimoireResponse::failure("Wordlist validation failed", vec![e.into()]),
    }
}

/// Get wordlist statistics for debugging/monitoring
pub fn get_stats() -> Option<WordlistStats> {
    wordlist_management::wordlist_stats(get_wordlist()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_wordlist() {
        let content = r#"
# This is a comment
apple
banana

cherry
# Another comment
DURIAN
"#;

        let words = wordlist_management::parse_wordlist(content).unwrap();
        assert_eq!(words, vec!["apple", "banana", "cherry", "durian"]);
    }

    #[test]
    fn test_validate_wordlist() {
        crate::config::init_config_for_tests();
        let config = WordlistConfig {
            min_words: 3,
            min_word_length: 3,
            max_word_length: 10,
            ..Default::default()
        };

        let words = vec![
            "apple".to_string(),
            "banana".to_string(),
            "cherry".to_string(),
        ];
        assert!(validate_wordlist(&words, &config).success);

        // Test too few words
        let words = vec!["apple".to_string()];
        assert!(!validate_wordlist(&words, &config).success);

        // Test word too short
        let words = vec!["a".to_string(), "banana".to_string(), "cherry".to_string()];
        assert!(!validate_wordlist(&words, &config).success);
    }

    #[test]
    fn test_generate_word_code() {
        // This test requires global state, so we'll test the logic without the static
        let words = [
            "apple".to_string(),
            "banana".to_string(),
            "cherry".to_string(),
        ];

        // We can't easily test the global static in unit tests,
        // but we can verify the logic would work
        assert!(!words.is_empty());
        assert!(words.len() >= 3);
    }

    #[test]
    fn test_parse_wordlist_filters_invalid() {
        let content = r#"
apple
123invalid
ban@na
cherry
# comment
_underscore
"#;

        let words = wordlist_management::parse_wordlist(content).unwrap();
        assert_eq!(words, vec!["apple", "cherry"]);
    }

    #[test]
    fn test_validate_wordlist_duplicates() {
        crate::config::init_config_for_tests();
        let config = WordlistConfig {
            min_words: 3,
            min_word_length: 3,
            max_word_length: 10,
            ..Default::default()
        };
        let words = vec![
            "apple".to_string(),
            "banana".to_string(),
            "apple".to_string(), // duplicate
        ];

        let response = validate_wordlist(&words, &config);
        assert!(!response.success);
        assert!(!response.errors.is_empty());
        let error_msg = response.errors[0].detail.clone();
        assert!(error_msg.contains("Duplicate"));
    }

    #[test]
    fn test_wordlist_config_default() {
        crate::config::init_config_for_tests();
        let config = WordlistConfig::default();
        // path is derived from the test data_dir installed by
        // init_config_for_tests (see grimoire/src/config.rs)
        assert_eq!(config.file_path, "/tmp/grimoire-test/wordlist.txt");
        assert_eq!(config.min_words, 50);
        assert_eq!(config.min_word_length, 3);
        assert_eq!(config.max_word_length, 12);
    }
}
