//! ordered entries: an append-mostly log per (kind, stream), read a page at a time by a time
//! cursor. a chat thread's messages are one stream. entries order by `at`, then by `id`, and an
//! entry id is unique within its stream, so a write of the same id twice keeps the first.

use std::cmp::Ordering;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zod_gen_derive::ZodSchema;

use super::contract::SocialStoreError;
use super::primitives::MAX_UNIX_MILLIS;

pub const ORDERED_PAGE_MAX: usize = 500;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[serde(deny_unknown_fields)]
pub struct OrderedCursor {
    pub at: i64,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OrderedEntry {
    pub id: String,
    pub at: i64,
    pub value: Value,
}

/// `before` reads the entries older than the cursor (or the newest, without one); `after` reads
/// the entries newer than it, the closest first. either way a page comes back newest first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrderedPage {
    Before {
        cursor: Option<OrderedCursor>,
        limit: usize,
    },
    After {
        cursor: OrderedCursor,
        limit: usize,
    },
}

impl OrderedPage {
    pub fn limit(&self) -> usize {
        match self {
            Self::Before { limit, .. } | Self::After { limit, .. } => *limit,
        }
    }
}

fn valid_name(value: &str) -> bool {
    (1..=128).contains(&value.chars().count())
}

fn valid_at(at: i64) -> bool {
    (0..=MAX_UNIX_MILLIS).contains(&at)
}

pub(crate) fn check_name(value: &str) -> Result<(), SocialStoreError> {
    valid_name(value)
        .then_some(())
        .ok_or_else(|| SocialStoreError::CorruptRecord {
            record_id: value.to_owned(),
            reason: "invalid ordered stream name".to_owned(),
        })
}

pub(crate) fn check_entry(entry: &OrderedEntry) -> Result<(), SocialStoreError> {
    (valid_name(&entry.id) && valid_at(entry.at))
        .then_some(())
        .ok_or_else(|| SocialStoreError::CorruptRecord {
            record_id: entry.id.clone(),
            reason: "invalid ordered entry".to_owned(),
        })
}

pub(crate) fn check_page(page: &OrderedPage) -> Result<(), SocialStoreError> {
    let cursor = match page {
        OrderedPage::Before { cursor, .. } => cursor.as_ref(),
        OrderedPage::After { cursor, .. } => Some(cursor),
    };
    if !(1..=ORDERED_PAGE_MAX).contains(&page.limit()) {
        return Err(SocialStoreError::Unavailable {
            operation: format!("ordered page limit must be 1..{ORDERED_PAGE_MAX}"),
        });
    }
    if cursor.is_some_and(|cursor| !valid_name(&cursor.id) || !valid_at(cursor.at)) {
        return Err(SocialStoreError::Unavailable {
            operation: "invalid ordered cursor".to_owned(),
        });
    }
    Ok(())
}

/// orders by (at, id).
fn compare_ordered(left: (i64, &str), right: (i64, &str)) -> Ordering {
    left.cmp(&right)
}

/// one page from entries in any order; the reference the store adapters agree with.
pub fn select_ordered_page<'a>(
    entries: impl IntoIterator<Item = &'a OrderedEntry>,
    page: &OrderedPage,
) -> Vec<OrderedEntry> {
    let mut all: Vec<_> = entries.into_iter().collect();
    all.sort_by(|a, b| compare_ordered((a.at, &a.id), (b.at, &b.id)));
    let key = |entry: &OrderedEntry, cursor: &OrderedCursor| {
        compare_ordered((entry.at, &entry.id), (cursor.at, &cursor.id))
    };
    let mut page: Vec<_> = match page {
        OrderedPage::After { cursor, limit } => all
            .into_iter()
            .filter(|entry| key(entry, cursor) == Ordering::Greater)
            .take(*limit)
            .cloned()
            .collect(),
        OrderedPage::Before { cursor, limit } => {
            let older: Vec<_> = all
                .into_iter()
                .filter(|entry| {
                    cursor
                        .as_ref()
                        .is_none_or(|c| key(entry, c) == Ordering::Less)
                })
                .collect();
            older[older.len().saturating_sub(*limit)..]
                .iter()
                .map(|entry| (*entry).clone())
                .collect()
        }
    };
    page.reverse();
    page
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn entry(id: &str, at: i64) -> OrderedEntry {
        OrderedEntry {
            id: id.to_owned(),
            at,
            value: json!(null),
        }
    }

    fn ids(page: &[OrderedEntry]) -> Vec<&str> {
        page.iter().map(|entry| entry.id.as_str()).collect()
    }

    #[test]
    fn pages_newest_first_around_a_cursor() {
        let entries = [entry("c", 2), entry("a", 1), entry("b", 2), entry("d", 3)];
        let cursor = |at, id: &str| OrderedCursor {
            at,
            id: id.to_owned(),
        };
        let before = |cursor, limit| OrderedPage::Before { cursor, limit };
        assert_eq!(
            ids(&select_ordered_page(&entries, &before(None, 2))),
            ["d", "c"]
        );
        assert_eq!(
            ids(&select_ordered_page(
                &entries,
                &before(Some(cursor(2, "c")), 5)
            )),
            ["b", "a"]
        );
        let after = OrderedPage::After {
            cursor: cursor(1, "a"),
            limit: 2,
        };
        assert_eq!(ids(&select_ordered_page(&entries, &after)), ["c", "b"]);
        assert!(check_page(&before(None, 0)).is_err());
        assert!(check_page(&before(None, ORDERED_PAGE_MAX + 1)).is_err());
        assert!(check_entry(&entry("", 1)).is_err());
    }
}
