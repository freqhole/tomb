//! local labels a person puts on a friend (alias, tags) and the bounds a received contact card
//! must meet before it is stored. pure functions; the shared fixtures decide the cases.

use std::collections::HashSet;

use serde_json::Value;

use super::super::profile::profile::{validate_bio, validate_display_name};
use super::super::{ContactProfile, PendingRequest, MAX_UNIX_MILLIS};

pub const ALIAS_MAX_CHARS: usize = 64;
pub const TAG_MAX_CHARS: usize = 32;
pub const MAX_TAGS: usize = 16;

/// a label or card that does not meet its bounds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct InvalidLabel;

/// what a sender claims about itself; only name, bio and accent are kept.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContactCardInput {
    pub name: String,
    pub bio: Option<String>,
    pub accent: Option<i64>,
}

/// a trimmed alias, or `None` when the input is `None` or blank (which clears it).
pub(crate) fn normalize_alias(value: Option<&str>) -> Result<Option<String>, InvalidLabel> {
    let Some(value) = value else {
        return Ok(None);
    };
    let name = validate_display_name(value).map_err(|_| InvalidLabel)?;
    if name.chars().count() > ALIAS_MAX_CHARS {
        return Err(InvalidLabel);
    }
    Ok((!name.is_empty()).then_some(name))
}

/// a trimmed tag: 1 to 32 characters, no control characters; case is kept.
pub(crate) fn normalize_tag(value: &str) -> Result<String, InvalidLabel> {
    let name = validate_display_name(value).map_err(|_| InvalidLabel)?;
    if name.is_empty() || name.chars().count() > TAG_MAX_CHARS {
        return Err(InvalidLabel);
    }
    Ok(name)
}

/// a stored list: at most 16 tags, each already normalized, no exact duplicates.
pub(crate) fn valid_tag_list(tags: &[String]) -> bool {
    if tags.len() > MAX_TAGS {
        return false;
    }
    let mut seen = HashSet::new();
    tags.iter().all(|tag| {
        normalize_tag(tag).is_ok_and(|normalized| normalized == *tag) && seen.insert(tag)
    })
}

/// the card a direct request carried; a relayed one is not proof of who sent it.
pub(crate) fn pending_card(pending: &PendingRequest) -> Option<ContactProfile> {
    if pending.body.relayed_by.is_some() {
        return None;
    }
    let card = pending.body.from.card.as_ref()?;
    let accent = match card
        .ext
        .get_raw("presentation")
        .and_then(|presentation| presentation.get("accent"))
        .and_then(Value::as_number)
    {
        None => None,
        Some(number) => Some(
            number
                .as_i64()
                .or_else(|| {
                    number
                        .as_f64()
                        .filter(|value| value.fract() == 0.0)
                        .map(|value| value as i64)
                })
                // a number that is not an integer makes the whole card invalid.
                .unwrap_or(i64::MAX),
        ),
    };
    normalize_contact_card(&ContactCardInput {
        name: card.display_name.clone()?,
        bio: card.bio.clone(),
        accent,
    })
}

/// a card that meets the profile bounds, or `None` (an invalid card is ignored, never partly kept).
pub(crate) fn normalize_contact_card(input: &ContactCardInput) -> Option<ContactProfile> {
    let name = validate_display_name(&input.name).ok()?;
    if name.is_empty() {
        return None;
    }
    let bio = match input.bio.as_deref() {
        None => None,
        Some(bio) => {
            let checked = validate_bio(bio).ok()?;
            (!checked.is_empty()).then_some(checked)
        }
    };
    if input
        .accent
        .is_some_and(|accent| !(-MAX_UNIX_MILLIS..=MAX_UNIX_MILLIS).contains(&accent))
    {
        return None;
    }
    Some(ContactProfile {
        name,
        bio,
        avatar: None,
        accent: input.accent,
    })
}
