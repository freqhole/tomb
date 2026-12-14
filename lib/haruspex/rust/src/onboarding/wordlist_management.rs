//! loading and validating wordlists for invite-code generation.

use std::collections::HashSet;
use std::path::Path;

use thiserror::Error;

use super::wordlist::WordlistService;

#[derive(Debug, Error)]
pub enum WordlistError {
    #[error("Wordlist file not found: {0}")]
    FileNotFound(String),
    #[error("IO error reading wordlist: {0}")]
    IoError(#[from] std::io::Error),
    #[error("No valid words found in wordlist")]
    NoValidWords,
    #[error("Wordlist validation failed: {0}")]
    ValidationFailed(String),
}

pub struct WordlistRules {
    pub min_words: usize,
    pub min_word_length: usize,
    pub max_word_length: usize,
}

pub fn load_wordlist(path: &Path, rules: &WordlistRules) -> Result<Vec<String>, WordlistError> {
    if !path.exists() {
        return Err(WordlistError::FileNotFound(path.to_string_lossy().into()));
    }
    let content = std::fs::read_to_string(path)?;
    let words = parse_wordlist(&content)?;
    validate_wordlist(&words, rules)?;
    Ok(words)
}

pub fn parse_wordlist(content: &str) -> Result<Vec<String>, WordlistError> {
    let words: Vec<_> = WordlistService::new()
        .parse_wordlist_content(content)
        .into_iter()
        .filter(|word| word.chars().all(|c| c.is_ascii_alphabetic()))
        .collect();
    if words.is_empty() {
        return Err(WordlistError::NoValidWords);
    }
    Ok(words)
}

pub fn validate_wordlist(words: &[String], rules: &WordlistRules) -> Result<(), WordlistError> {
    if words.len() < rules.min_words {
        return Err(WordlistError::ValidationFailed(format!(
            "Too few words: {} (minimum: {})",
            words.len(),
            rules.min_words
        )));
    }
    let invalid_words: Vec<_> = words
        .iter()
        .filter(|word| word.len() < rules.min_word_length || word.len() > rules.max_word_length)
        .collect();
    if !invalid_words.is_empty() {
        return Err(WordlistError::ValidationFailed(format!(
            "Words with invalid length (must be {}-{} chars): {:?}",
            rules.min_word_length, rules.max_word_length, invalid_words
        )));
    }
    let mut unique_words = HashSet::new();
    let duplicates: Vec<_> = words
        .iter()
        .filter(|word| !unique_words.insert(*word))
        .collect();
    if !duplicates.is_empty() {
        return Err(WordlistError::ValidationFailed(format!(
            "Duplicate words found: {:?}",
            duplicates
        )));
    }
    Ok(())
}

#[derive(Debug)]
pub struct WordlistStats {
    pub word_count: usize,
    pub entropy_bits: f64,
    pub avg_word_length: f64,
    pub combinations_2_words: u64,
    pub combinations_3_words: u64,
    pub combinations_4_words: u64,
}

pub fn wordlist_stats(words: &[String]) -> Option<WordlistStats> {
    if words.is_empty() {
        return None;
    }
    Some(WordlistStats {
        word_count: words.len(),
        entropy_bits: (words.len() as f64).log2(),
        avg_word_length: words.iter().map(|w| w.len()).sum::<usize>() as f64 / words.len() as f64,
        combinations_2_words: (words.len() as f64).powi(2) as u64,
        combinations_3_words: (words.len() as f64).powi(3) as u64,
        combinations_4_words: (words.len() as f64).powi(4) as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn load_filters_and_validates_with_caller_rules() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("words.txt");
        let rules = WordlistRules {
            min_words: 2,
            min_word_length: 3,
            max_word_length: 8,
        };
        assert!(matches!(
            load_wordlist(&path, &rules),
            Err(WordlistError::FileNotFound(_))
        ));
        std::fs::write(&path, "# comment\nAPPLE\nban@na\npear\n").unwrap();
        let words = load_wordlist(&path, &rules).unwrap();
        assert_eq!(words, ["apple", "pear"]);
        assert_eq!(wordlist_stats(&words).unwrap().combinations_3_words, 8);
        assert!(wordlist_stats(&[]).is_none());

        std::fs::write(&path, "APPLE\napple\n").unwrap();
        assert!(matches!(
            load_wordlist(&path, &rules),
            Err(WordlistError::ValidationFailed(message)) if message.contains("Duplicate")
        ));
        std::fs::write(&path, "123\n# none\n").unwrap();
        assert!(matches!(
            load_wordlist(&path, &rules),
            Err(WordlistError::NoValidWords)
        ));
    }
}
