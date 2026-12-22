use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    identity::{Ed25519Signer, PeerKey},
    peer::IdSource,
};

macro_rules! cast {
    ($($variant:ident => ($name:literal, $display:literal, $bio:literal)),+ $(,)?) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[serde(rename_all = "lowercase")]
        pub enum CastName { $($variant),+ }

        impl CastName {
            pub const ALL: [Self; 8] = [$(Self::$variant),+];

            pub const fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $name),+ }
            }
        }

        pub fn cast_member(name: CastName) -> CastMember {
            let (display_name, bio) = match name { $(CastName::$variant => ($display, $bio)),+ };
            CastMember { name, key: cast_key(name), display_name, bio }
        }
    };
}

cast! {
    Nancy => ("nancy", "nancy", "always has a plan and a spare snack to share."),
    Sluggo => ("sluggo", "sluggo", "likes a slow morning and a fast game of tag."),
    Fritzi => ("fritzi", "fritzi", "knows how to make everyone feel at home."),
    Rollo => ("rollo", "rollo", "loves sharing his latest finds with friends."),
    Butch => ("butch", "butch", "can turn any afternoon into a pickup game."),
    Irma => ("irma", "irma", "brings good stories and remembers the little things."),
    Oona => ("oona", "oona goosepimple", "finds a little wonder in every ordinary day."),
    Phil => ("phil", "phil fumble", "never lets a small mishap spoil a good laugh."),
}

/// a fictional test identity and its display card.
pub struct CastMember {
    pub name: CastName,
    pub key: &'static PeerKey,
    pub display_name: &'static str,
    pub bio: &'static str,
}

/// signs as a fictional character using a public seed; never for real identities.
pub fn cast_signer(name: CastName) -> &'static Ed25519Signer {
    static SIGNERS: OnceLock<[Ed25519Signer; 8]> = OnceLock::new();
    &SIGNERS.get_or_init(|| {
        CastName::ALL.map(|name| {
            let seed = Sha256::digest(format!("haruspex-cast:{}", name.as_str()));
            Ed25519Signer::from_seed(&seed.into())
        })
    })[name as usize]
}

pub fn cast_key(name: CastName) -> &'static PeerKey {
    cast_signer(name).key()
}

pub fn cast_by_key(key: &PeerKey) -> Option<CastMember> {
    CastName::ALL
        .into_iter()
        .find(|&name| cast_key(name) == key)
        .map(cast_member)
}

/// generates json tuple ids with one counter shared across purposes.
pub struct SeqIds {
    seed: String,
    sequence: Mutex<u128>,
}

impl SeqIds {
    pub fn new(seed: impl Into<String>) -> Self {
        Self {
            seed: seed.into(),
            sequence: Mutex::new(0),
        }
    }
}

impl IdSource for SeqIds {
    fn next(&self, purpose: &str) -> String {
        let mut sequence = self.sequence.lock().unwrap();
        let id = serde_json::to_string(&[&self.seed, purpose, &sequence.to_string()])
            .expect("strings always serialize");
        *sequence = sequence
            .checked_add(1)
            .expect("scenario id counter exhausted");
        id
    }
}
