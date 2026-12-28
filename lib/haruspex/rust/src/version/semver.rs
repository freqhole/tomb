//! strict semantic versions for release versions on the wire and in policy.
//!
//! the format is `major.minor.patch` with an optional `-prerelease`; build metadata after `+` is
//! checked and dropped. leading zeros, empty parts and anything over 64 bytes are refused. the
//! order is the standard one: a prerelease sorts below its release, numeric identifiers compare
//! as numbers and sort below alphanumeric ones.

use std::cmp::Ordering;
use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use thiserror::Error;

/// the longest accepted version text, build metadata included.
pub const MAX_VERSION_BYTES: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
#[non_exhaustive]
pub enum VersionError {
    #[error("version is empty")]
    Empty,
    #[error("version is longer than {MAX_VERSION_BYTES} bytes")]
    TooLong,
    #[error("malformed version: {0}")]
    Malformed(&'static str),
    #[error("a range must start below where it ends")]
    EmptyRange,
    #[error("agent name must be 1 to 64 bytes")]
    BadAgentName,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Semver {
    major: u32,
    minor: u32,
    patch: u32,
    prerelease: Vec<String>,
}

fn is_identifier(text: &str) -> bool {
    !text.is_empty()
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn is_numeric(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

fn number(text: &str) -> Result<u32, VersionError> {
    if !is_numeric(text) {
        return Err(VersionError::Malformed("a part is not a number"));
    }
    if text.len() > 1 && text.starts_with('0') {
        return Err(VersionError::Malformed("a number has a leading zero"));
    }
    text.parse()
        .map_err(|_| VersionError::Malformed("a number is too large"))
}

impl Semver {
    pub fn new(major: u32, minor: u32, patch: u32) -> Self {
        Self {
            major,
            minor,
            patch,
            prerelease: Vec::new(),
        }
    }

    pub fn parse(text: &str) -> Result<Self, VersionError> {
        if text.is_empty() {
            return Err(VersionError::Empty);
        }
        if text.len() > MAX_VERSION_BYTES {
            return Err(VersionError::TooLong);
        }
        let (rest, build) = match text.split_once('+') {
            Some((rest, build)) => (rest, Some(build)),
            None => (text, None),
        };
        if build.is_some_and(|build| !build.split('.').all(is_identifier)) {
            return Err(VersionError::Malformed("bad build metadata"));
        }
        let (core, prerelease) = match rest.split_once('-') {
            Some((core, prerelease)) => (core, Some(prerelease)),
            None => (rest, None),
        };
        let parts: Vec<&str> = core.split('.').collect();
        let [major, minor, patch] = parts[..] else {
            return Err(VersionError::Malformed("expected major.minor.patch"));
        };
        let mut version = Self::new(number(major)?, number(minor)?, number(patch)?);
        if let Some(prerelease) = prerelease {
            for identifier in prerelease.split('.') {
                if !is_identifier(identifier) {
                    return Err(VersionError::Malformed("bad prerelease identifier"));
                }
                if is_numeric(identifier) && identifier.len() > 1 && identifier.starts_with('0') {
                    return Err(VersionError::Malformed(
                        "a numeric prerelease identifier has a leading zero",
                    ));
                }
                version.prerelease.push(identifier.to_owned());
            }
        }
        Ok(version)
    }

    pub fn major(&self) -> u32 {
        self.major
    }

    pub fn minor(&self) -> u32 {
        self.minor
    }

    pub fn patch(&self) -> u32 {
        self.patch
    }

    pub fn prerelease(&self) -> &[String] {
        &self.prerelease
    }
}

fn compare_identifiers(left: &str, right: &str) -> Ordering {
    match (is_numeric(left), is_numeric(right)) {
        (true, true) => left.len().cmp(&right.len()).then_with(|| left.cmp(right)),
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => left.cmp(right),
    }
}

fn compare_prerelease(left: &[String], right: &[String]) -> Ordering {
    match (left.is_empty(), right.is_empty()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        (false, false) => left
            .iter()
            .zip(right)
            .map(|(left, right)| compare_identifiers(left, right))
            .find(|order| order.is_ne())
            .unwrap_or_else(|| left.len().cmp(&right.len())),
    }
}

impl Ord for Semver {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| compare_prerelease(&self.prerelease, &other.prerelease))
    }
}

impl PartialOrd for Semver {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for Semver {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if !self.prerelease.is_empty() {
            write!(formatter, "-{}", self.prerelease.join("."))?;
        }
        Ok(())
    }
}

impl Serialize for Semver {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.collect_str(self)
    }
}

/// a semver string on the wire; the parser, not the schema, checks its shape.
impl zod_gen::ZodSchema for Semver {
    fn zod_schema() -> String {
        zod_gen::zod_string().to_string()
    }
}

impl<'de> Deserialize<'de> for Semver {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let text = String::deserialize(deserializer)?;
        Self::parse(&text).map_err(serde::de::Error::custom)
    }
}

/// a plain `[from, to)` pair: `from` is inside, `to` is not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionRange {
    from: Semver,
    to: Semver,
}

impl VersionRange {
    pub fn new(from: Semver, to: Semver) -> Result<Self, VersionError> {
        if from >= to {
            return Err(VersionError::EmptyRange);
        }
        Ok(Self { from, to })
    }

    pub fn from(&self) -> &Semver {
        &self.from
    }

    pub fn to(&self) -> &Semver {
        &self.to
    }

    pub fn contains(&self, version: &Semver) -> bool {
        &self.from <= version && version < &self.to
    }
}
