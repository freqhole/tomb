//! no source directory grows past a fixed number of files. remove the rule by deleting this
//! file and its `mod` line.

use std::collections::BTreeMap;
use std::path::Path;

use super::scan::{is_test_file, relative, rust_files};

const MAX_FILES_PER_DIRECTORY: usize = 10;
const DIR_BASELINE: &[(&str, usize)] = &[("record", 11)];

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
