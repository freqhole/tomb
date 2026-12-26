//! a friend's alias merges by its own clock and each tag by its own add or remove clock, so a tag
//! added on one device and another tag added or removed on a sibling both survive. `tag_hlc` holds a
//! clock for every tag held and for the newest removals; the rest of the edge still goes to the newer
//! record. a record without label clocks (an older release, or one never synced) states its whole list
//! at its own clock. pure functions; the twin of the ts sync merge.

use std::collections::{BTreeMap, HashSet};

use serde_json::{json, Map, Value};

use super::hlc::{parse_hlc, MAX_WIRE_COUNTER};
use super::merge::SyncBody;
use crate::social::{normalize_tag, MAX_TAGS_PER_FRIEND};

pub(crate) const ALIAS_HLC: &str = "alias_hlc";
pub(crate) const TAG_HLC: &str = "tag_hlc";
pub(crate) const CLOCK_FIELDS: [&str; 2] = [ALIAS_HLC, TAG_HLC];
/// the sync clocks a friend edge keeps: one per tag held plus the newest removals.
const MAX_TAG_CLOCKS: usize = 2 * MAX_TAGS_PER_FRIEND;
const MAX_CLOCK_CHARS: usize = 290;

#[derive(Debug, PartialEq)]
pub(super) struct Labels {
    alias: Value,
    alias_hlc: String,
    tags: Vec<String>,
    tag_hlc: BTreeMap<String, String>,
}

impl Labels {
    pub(super) fn apply(self, body: &mut SyncBody) {
        body.fields.insert("alias".to_owned(), self.alias);
        body.fields
            .insert(ALIAS_HLC.to_owned(), json!(self.alias_hlc));
        body.fields.insert("tags".to_owned(), json!(self.tags));
        body.fields.insert(TAG_HLC.to_owned(), json!(self.tag_hlc));
    }
}

fn tags_of(body: &SyncBody) -> Vec<String> {
    body.fields
        .get("tags")
        .and_then(Value::as_array)
        .map(|tags| {
            tags.iter()
                .filter_map(|tag| tag.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

fn clocks_of(body: &SyncBody) -> Option<&Map<String, Value>> {
    body.fields.get(TAG_HLC).and_then(Value::as_object)
}

fn alias_of(body: &SyncBody) -> &Value {
    body.fields.get("alias").unwrap_or(&Value::Null)
}

fn tag_clock<'a>(body: &'a SyncBody, tag: &str) -> &'a str {
    match clocks_of(body) {
        None => &body.envelope.hlc,
        Some(clocks) => clocks.get(tag).and_then(Value::as_str).unwrap_or(""),
    }
}

fn alias_clock(body: &SyncBody) -> &str {
    body.fields
        .get(ALIAS_HLC)
        .and_then(Value::as_str)
        .unwrap_or(&body.envelope.hlc)
}

/// the shape a received edge's label clocks must have: optional, bounded, keyed by stored tags.
pub(crate) fn valid_shape(body: &SyncBody) -> bool {
    let clock = |value: &Value| {
        value
            .as_str()
            .is_some_and(|text| text.chars().count() <= MAX_CLOCK_CHARS)
    };
    body.fields.get(ALIAS_HLC).is_none_or(clock)
        && body.fields.get(TAG_HLC).is_none_or(|clocks| {
            clocks.as_object().is_some_and(|clocks| {
                clocks.len() <= MAX_TAG_CLOCKS
                    && clocks.iter().all(|(tag, value)| {
                        normalize_tag(tag).is_ok_and(|normalized| normalized == *tag)
                            && clock(value)
                    })
            })
        })
}

/// every label clock parses, is in wire range and is no newer than the record it rides on.
pub(super) fn sound(body: &SyncBody) -> bool {
    let tags = match body.fields.get(TAG_HLC) {
        None => Vec::new(),
        Some(Value::Object(clocks)) => clocks.values().collect(),
        Some(_) => return false,
    };
    body.fields
        .get(ALIAS_HLC)
        .into_iter()
        .chain(tags)
        .all(|value| {
            value.as_str().is_some_and(|text| {
                text.is_empty()
                    || parse_hlc(text).is_some_and(|(_, counter, _)| counter <= MAX_WIRE_COUNTER)
                        && text <= body.envelope.hlc.as_str()
            })
        })
}

/// the tags of `order` still present, the first ones up to the bound, and their clocks plus the newest
/// removals; the count of present tags past the bound is returned so the caller can report it.
fn settle(
    order: &[String],
    present: &HashSet<String>,
    clocks: &BTreeMap<String, String>,
) -> (Vec<String>, BTreeMap<String, String>, usize) {
    let mut seen = HashSet::new();
    let mut tags: Vec<String> = order
        .iter()
        .filter(|tag| present.contains(*tag) && seen.insert(tag.as_str()))
        .cloned()
        .collect();
    let dropped = tags.len().saturating_sub(MAX_TAGS_PER_FRIEND);
    tags.truncate(MAX_TAGS_PER_FRIEND);
    let mut removed: Vec<_> = clocks
        .iter()
        .filter(|(tag, _)| !tags.contains(tag))
        .collect();
    removed.sort_by(|(a, x), (b, y)| y.cmp(x).then(a.cmp(b)));
    let tag_hlc = tags
        .iter()
        .chain(
            removed
                .into_iter()
                .take(MAX_TAG_CLOCKS - tags.len())
                .map(|(tag, _)| tag),
        )
        .map(|tag| (tag.clone(), clocks.get(tag).cloned().unwrap_or_default()))
        .collect();
    (tags, tag_hlc, dropped)
}

/// the labels of two live copies of one edge, merged per label, and the tags dropped past the bound.
pub(super) fn merge(held: &SyncBody, incoming: &SyncBody, newer: bool) -> (Labels, usize) {
    let (first, second) = if newer {
        (incoming, held)
    } else {
        (held, incoming)
    };
    let (in_held, in_incoming) = (tags_of(held), tags_of(incoming));
    let order: Vec<String> = tags_of(first).into_iter().chain(tags_of(second)).collect();
    let names: HashSet<&str> = order
        .iter()
        .map(String::as_str)
        .chain(
            clocks_of(held)
                .into_iter()
                .flat_map(Map::keys)
                .map(String::as_str),
        )
        .chain(
            clocks_of(incoming)
                .into_iter()
                .flat_map(Map::keys)
                .map(String::as_str),
        )
        .collect();
    let mut clocks = BTreeMap::new();
    let mut present = HashSet::new();
    for tag in names {
        let (mine, theirs) = (tag_clock(held, tag), tag_clock(incoming, tag));
        let (here, there) = (
            in_held.iter().any(|t| t == tag),
            in_incoming.iter().any(|t| t == tag),
        );
        clocks.insert(tag.to_owned(), mine.max(theirs).to_owned());
        // the same clock is the same write; only a merge past the tag bound tells them apart, and then
        // removal wins.
        if match mine.cmp(theirs) {
            std::cmp::Ordering::Greater => here,
            std::cmp::Ordering::Less => there,
            std::cmp::Ordering::Equal => here && there,
        } {
            present.insert(tag.to_owned());
        }
    }
    let alias = if alias_clock(incoming) > alias_clock(held) {
        incoming
    } else {
        held
    };
    let (tags, tag_hlc, dropped) = settle(&order, &present, &clocks);
    let labels = Labels {
        alias: alias_of(alias).clone(),
        alias_hlc: alias_clock(alias).to_owned(),
        tags,
        tag_hlc,
    };
    (labels, dropped)
}

/// whether `record` already says what `labels` say, clocks included.
pub(super) fn same(record: &SyncBody, labels: &Labels) -> bool {
    *alias_of(record) == labels.alias
        && alias_clock(record) == labels.alias_hlc
        && tags_of(record) == labels.tags
        && labels
            .tag_hlc
            .iter()
            .all(|(tag, clock)| tag_clock(record, tag) == clock)
}

/// gives the alias and each tag that changed since `old` the clock of `next`, as a local edit does.
pub(crate) fn stamp(old: Option<&SyncBody>, next: &mut SyncBody) {
    let before = old.map(tags_of).unwrap_or_default();
    let after = tags_of(next);
    let hlc = &next.envelope.hlc;
    let names: HashSet<&str> = before
        .iter()
        .chain(&after)
        .map(String::as_str)
        .chain(
            old.and_then(clocks_of)
                .into_iter()
                .flat_map(Map::keys)
                .map(String::as_str),
        )
        .collect();
    let clocks: BTreeMap<String, String> = names
        .into_iter()
        .map(|tag| {
            let clock = match old {
                Some(old) if before.iter().any(|t| t == tag) == after.iter().any(|t| t == tag) => {
                    tag_clock(old, tag)
                }
                _ => hlc,
            };
            (tag.to_owned(), clock.to_owned())
        })
        .collect();
    let alias_hlc = match old {
        Some(old) if alias_of(old) == alias_of(next) => alias_clock(old),
        _ => hlc,
    }
    .to_owned();
    let (tags, tag_hlc, _) = settle(&after, &after.iter().cloned().collect(), &clocks);
    Labels {
        alias: alias_of(next).clone(),
        alias_hlc,
        tags,
        tag_hlc,
    }
    .apply(next);
}
