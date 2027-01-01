//! the plain data this module passes around, and its byte formats. an envelope is what a relay
//! would hold: a suite string, a thread id, a kind and the opaque mls bytes; everything else
//! (the content type, the sender) is inside the sealed bytes.

use super::error::SealError;

const VERSION: u8 = 2;
const TICKET_VERSION: u8 = 1;
const MAX_SUITE_BYTES: usize = 32;
const MAX_THREAD_BYTES: usize = 64;
const MAX_STATE_IDS: usize = 3;

/// one device of one identity, as named by a credential. `device` is the peer key text
/// (`ed25519-v1:<hex>`); `identity` is the person the device belongs to.
#[derive(
    Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, serde::Serialize, serde::Deserialize,
)]
#[non_exhaustive]
pub struct DeviceRef {
    pub identity: String,
    pub device: String,
}

impl DeviceRef {
    pub fn new(identity: impl Into<String>, device: impl Into<String>) -> Self {
        Self {
            identity: identity.into(),
            device: device.into(),
        }
    }

    /// `identity|device`, the form an allowed list takes across the wasm boundary.
    pub fn to_wire(&self) -> String {
        format!("{}|{}", self.identity, self.device)
    }

    pub fn from_wire(text: &str) -> Option<Self> {
        let (identity, device) = text.split_once('|')?;
        Some(Self::new(identity, device))
    }

    /// parses a newline separated list of `identity|device`.
    pub fn list_from_wire(text: &str) -> Vec<Self> {
        text.lines().filter_map(Self::from_wire).collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum EnvelopeKind {
    Welcome,
    Commit,
    Application,
}

impl EnvelopeKind {
    fn byte(self) -> u8 {
        match self {
            Self::Welcome => 1,
            Self::Commit => 2,
            Self::Application => 3,
        }
    }

    fn from_byte(byte: u8) -> Option<Self> {
        match byte {
            1 => Some(Self::Welcome),
            2 => Some(Self::Commit),
            3 => Some(Self::Application),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct Envelope {
    pub suite: String,
    pub thread: Vec<u8>,
    pub kind: EnvelopeKind,
    pub state_ids: Vec<[u8; 32]>,
    pub body: Vec<u8>,
}

impl Envelope {
    pub fn new(suite: &str, thread: &[u8], kind: EnvelopeKind, body: Vec<u8>) -> Self {
        Self {
            suite: suite.to_string(),
            thread: thread.to_vec(),
            kind,
            state_ids: Vec::new(),
            body,
        }
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = vec![VERSION, self.suite.len() as u8];
        out.extend_from_slice(self.suite.as_bytes());
        out.push(self.thread.len() as u8);
        out.extend_from_slice(&self.thread);
        out.push(self.kind.byte());
        out.push(self.state_ids.len() as u8);
        for state_id in &self.state_ids {
            out.extend_from_slice(state_id);
        }
        out.extend_from_slice(&self.body);
        out
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self, SealError> {
        let mut reader = Reader(bytes);
        if reader.byte()? != VERSION {
            return Err(SealError::MalformedEnvelope);
        }
        let suite = reader.text(MAX_SUITE_BYTES)?;
        let thread = reader.sized(MAX_THREAD_BYTES)?.to_vec();
        let kind = EnvelopeKind::from_byte(reader.byte()?).ok_or(SealError::MalformedEnvelope)?;
        let count = reader.byte()? as usize;
        if count > MAX_STATE_IDS
            || (kind == EnvelopeKind::Welcome && count == 0)
            || (kind != EnvelopeKind::Welcome && count != 1)
        {
            return Err(SealError::MalformedEnvelope);
        }
        let mut state_ids = Vec::with_capacity(count);
        for _ in 0..count {
            state_ids.push(
                reader
                    .fixed_32()?
                    .try_into()
                    .expect("fixed state id length"),
            );
        }
        Ok(Self {
            suite,
            thread,
            kind,
            state_ids,
            body: reader.0.to_vec(),
        })
    }
}

/// a key package (a prepared key for adding a device to a thread while it is offline), tagged with
/// the suite it was made for.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct Ticket {
    pub suite: String,
    pub bytes: Vec<u8>,
}

impl Ticket {
    pub fn new(suite: &str, bytes: Vec<u8>) -> Self {
        Self {
            suite: suite.to_string(),
            bytes,
        }
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = vec![TICKET_VERSION, self.suite.len() as u8];
        out.extend_from_slice(self.suite.as_bytes());
        out.extend_from_slice(&self.bytes);
        out
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self, SealError> {
        let mut reader = Reader(bytes);
        if reader.byte()? != TICKET_VERSION {
            return Err(SealError::MalformedEnvelope);
        }
        let suite = reader.text(MAX_SUITE_BYTES)?;
        Ok(Self {
            suite,
            bytes: reader.0.to_vec(),
        })
    }
}

/// what opening an envelope produced.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum Opened {
    Message {
        thread: Vec<u8>,
        content_type: String,
        bytes: Vec<u8>,
        sender: DeviceRef,
    },
    Commit {
        thread: Vec<u8>,
        epoch: u64,
    },
    Joined {
        thread: Vec<u8>,
        suite: String,
    },
    Removed {
        thread: Vec<u8>,
    },
}

/// what this device remembers about a thread beside the mls state.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct ThreadMeta {
    pub thread: Vec<u8>,
    pub suite: String,
    /// the library that produced the state (see `suite::LIBRARY`).
    pub library: String,
    pub created_at: u64,
    pub rotated_at: u64,
    pub superseded_by: Option<Vec<u8>>,
    pub lineage: Vec<String>,
    pub pending_state_id: Option<String>,
}

impl ThreadMeta {
    pub fn new(thread: &[u8], suite: &str, library: &str, now: u64) -> Self {
        Self {
            thread: thread.to_vec(),
            suite: suite.to_string(),
            library: library.to_string(),
            created_at: now,
            rotated_at: now,
            superseded_by: None,
            lineage: Vec::new(),
            pending_state_id: None,
        }
    }

    pub(super) fn to_text(&self) -> Vec<u8> {
        let superseded = self.superseded_by.as_deref().map(hex).unwrap_or_default();
        let lineage = self.lineage.join(",");
        let pending = self.pending_state_id.as_deref().unwrap_or_default();
        format!(
            "{}\n{}\n{}\n{}\n{}\n{}\n{}",
            self.suite,
            self.library,
            self.created_at,
            self.rotated_at,
            superseded,
            lineage,
            pending
        )
        .into_bytes()
    }

    pub(super) fn from_text(thread: &[u8], bytes: &[u8]) -> Option<Self> {
        let text = std::str::from_utf8(bytes).ok()?;
        let mut lines = text.split('\n');
        let suite = lines.next()?.to_string();
        let library = lines.next()?.to_string();
        let created_at = lines.next()?.parse().ok()?;
        let rotated_at = lines.next()?.parse().ok()?;
        let superseded = lines.next()?;
        let lineage = lines
            .next()?
            .split(',')
            .filter(|state| !state.is_empty())
            .map(str::to_string)
            .collect();
        let pending_state_id = lines
            .next()
            .filter(|state| !state.is_empty())
            .map(str::to_string);
        let superseded_by = if superseded.is_empty() {
            None
        } else {
            Some(unhex(superseded)?)
        };
        Some(Self {
            thread: thread.to_vec(),
            suite,
            library,
            created_at,
            rotated_at,
            superseded_by,
            lineage,
            pending_state_id,
        })
    }
}

pub(super) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(super) fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(text.get(at..at + 2)?, 16).ok())
        .collect()
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn byte(&mut self) -> Result<u8, SealError> {
        let (first, rest) = self.0.split_first().ok_or(SealError::MalformedEnvelope)?;
        self.0 = rest;
        Ok(*first)
    }

    fn sized(&mut self, max: usize) -> Result<&'a [u8], SealError> {
        let len = self.byte()? as usize;
        if len > max || len > self.0.len() {
            return Err(SealError::MalformedEnvelope);
        }
        let (head, rest) = self.0.split_at(len);
        self.0 = rest;
        Ok(head)
    }

    fn fixed_32(&mut self) -> Result<&'a [u8], SealError> {
        let (head, rest) = self
            .0
            .split_at_checked(32)
            .ok_or(SealError::MalformedEnvelope)?;
        self.0 = rest;
        Ok(head)
    }

    fn text(&mut self, max: usize) -> Result<String, SealError> {
        String::from_utf8(self.sized(max)?.to_vec()).map_err(|_| SealError::MalformedEnvelope)
    }
}
