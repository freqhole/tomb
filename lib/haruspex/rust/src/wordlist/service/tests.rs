use super::*;

#[test]
fn test_generate_wordlist_default() {
    let service = WordlistService::new();
    let config = WordlistConfig::default();
    let result = service.generate_wordlist(&config).unwrap();

    assert_eq!(result.requested_count, 100);
    assert!(result.actual_count > 0);
    assert!(!result.categories_used.is_empty());
    assert!(result.entropy_bits > 0.0);
}

#[test]
fn test_generate_wordlist_specific_categories() {
    let service = WordlistService::new();
    let config = WordlistConfig {
        count: 10,
        include_silly: true,
        include_animals: false,
        include_food: false,
        mixed: true,
    };
    let result = service.generate_wordlist(&config).unwrap();

    assert_eq!(result.categories_used, vec!["silly"]);
    assert!(result.actual_count > 0);

    // Check that all words are from silly category
    for word in &result.words {
        assert!(SILLY_WORDS.contains(&word.as_str()));
    }
}

#[test]
fn test_parse_wordlist_content() {
    let service = WordlistService::new();
    let content = "apple\nbanana\n# comment\n\ncherry\n";
    let words = service.parse_wordlist_content(content);
    assert_eq!(words, vec!["apple", "banana", "cherry"]);
}

#[test]
fn test_validate_wordlist_content() {
    let service = WordlistService::new();

    // Valid wordlist
    let valid_content = "apple\nbanana\ncherry\n";
    let result = service.validate_wordlist_content(valid_content);
    assert!(result.is_valid);
    assert_eq!(result.total_words, 3);
    assert_eq!(result.unique_words, 3);
    assert!(result.issues.is_empty());

    // Invalid wordlist with duplicates
    let invalid_content = "apple\napple\nbanana\n";
    let result = service.validate_wordlist_content(invalid_content);
    assert!(!result.is_valid);
    assert_eq!(result.total_words, 3);
    assert_eq!(result.unique_words, 2);
    assert!(!result.issues.is_empty());

    // Empty wordlist
    let empty_content = "";
    let result = service.validate_wordlist_content(empty_content);
    assert!(!result.is_valid);
    assert_eq!(result.total_words, 0);
    assert!(result
        .issues
        .iter()
        .any(|issue| issue.contains("No words found")));

    // Wordlist with invalid characters
    let invalid_chars_content = "apple\nban@na\ncherry\n";
    let result = service.validate_wordlist_content(invalid_chars_content);
    assert!(!result.is_valid);
    assert!(result
        .issues
        .iter()
        .any(|issue| issue.contains("Invalid words")));

    // Wordlist with words that are too short or too long
    let length_issues_content = "a\napple\nsupercalifragilisticexpialidocious\n";
    let result = service.validate_wordlist_content(length_issues_content);
    assert!(!result.is_valid);
    assert!(result
        .issues
        .iter()
        .any(|issue| issue.contains("too short") || issue.contains("too long")));
}

#[test]
fn test_get_wordlist_stats() {
    let service = WordlistService::new();
    let content = "apple\nbanana\ncherry\n";
    let stats = service.get_wordlist_stats_content(content);

    assert_eq!(stats.total_words, 3);
    assert_eq!(stats.unique_words, 3);
    assert_eq!(stats.min_length, 5); // apple
    assert_eq!(stats.max_length, 6); // banana, cherry
    assert!((stats.average_length - 5.67).abs() < 0.01);
    assert!(stats.entropy_bits > 0.0);
    assert_eq!(stats.combinations_2_words, 9);
    assert_eq!(stats.combinations_3_words, 27);
    assert_eq!(stats.combinations_4_words, 81);
}
