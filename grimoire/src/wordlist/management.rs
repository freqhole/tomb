//! the instance's configured wordlist, loaded on first use, and invite code
//! generation over it. parsing, validation and code shapes live in haruspex.

use crate::response::GrimoireResponse;
use haruspex::invite::code::{generate_code, CodeStyle, InviteCodeGenerationError};
use haruspex::wordlist::management::{LazyWordlist, WordlistRules};
pub use haruspex::wordlist::management::{WordlistError, WordlistStats};
use std::path::Path;

static WORDLIST: LazyWordlist = LazyWordlist::new();

/// where to load the wordlist from and what it must satisfy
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

fn load(config: &WordlistConfig) -> Result<&'static [String], WordlistError> {
    WORDLIST.get_or_load(Path::new(&config.file_path), &config.rules())
}

fn load_failure<T>(error: WordlistError) -> GrimoireResponse<T> {
    let message = match &error {
        WordlistError::FileNotFound(_) => "Wordlist file not found",
        WordlistError::IoError(_) => "Failed to read wordlist file",
        WordlistError::NoValidWords => "Failed to parse wordlist",
        WordlistError::ValidationFailed(_) => "Wordlist validation failed",
    };
    GrimoireResponse::failure(message, vec![error.into()])
}

/// load the wordlist now, so a bad file is reported at setup rather than at
/// the first invite. loading is idempotent: the words loaded first are kept.
pub fn initialize_wordlist(config: &WordlistConfig) -> GrimoireResponse<()> {
    match load(config) {
        Ok(_) => GrimoireResponse::success("Wordlist initialized successfully", ()),
        Err(error) => load_failure(error),
    }
}

pub fn is_initialized() -> bool {
    WORDLIST.loaded().is_some()
}

/// `count` fresh codes in `style`. a word style loads the configured wordlist
/// the first time it is needed.
pub fn generate_codes(style: CodeStyle, count: u32) -> GrimoireResponse<Vec<String>> {
    let words = match style {
        CodeStyle::Numeric(_) => &[][..],
        CodeStyle::Words(_) => match WORDLIST.loaded() {
            Some(words) => words,
            None => match load(&WordlistConfig::default()) {
                Ok(words) => words,
                Err(error) => return load_failure(error),
            },
        },
    };
    let mut codes = Vec::with_capacity(count as usize);
    for _ in 0..count {
        match generate_code(style, words) {
            Ok(code) => codes.push(code),
            Err(InviteCodeGenerationError::EmptyWordlist) => {
                return GrimoireResponse::failure(
                    "No valid words in wordlist",
                    vec![WordlistError::NoValidWords.into()],
                );
            }
        }
    }
    GrimoireResponse::success("Codes generated successfully", codes)
}

/// one word code with `word_count` words, for the CLI
pub fn generate_word_code(word_count: usize) -> GrimoireResponse<String> {
    let response = generate_codes(CodeStyle::Words(word_count), 1);
    GrimoireResponse {
        data: response.data.and_then(|mut codes| codes.pop()),
        success: response.success,
        message: response.message,
        errors: response.errors,
    }
}
