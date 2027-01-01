//! `haruspex.relay-hubs`: which relay hub holds each app a person shares with friends, so a
//! friend on another hub for the same app also collects there. friend-only, peer-owned.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    identity::PeerKey,
    record::{Ext, RecordLimits},
    social::SocialSnapshot,
};

use super::{Context, PeerError, FRIEND_EXT};

pub(super) const RELAY_HUBS: &str = "haruspex.relay-hubs";
/// at most this many friends' relay hubs are collected from on each refresh, after this
/// peer's own (`MAX_RELAYS`).
const MAX_FRIEND_HUBS: usize = 3;

#[derive(Serialize, Deserialize)]
struct RelayHubs {
    v: u8,
    /// app id to the hub key's canonical text.
    apps: BTreeMap<String, String>,
}

impl Context {
    /// the hubs for the apps already in `ext` (disclosed to this friend) whose relay hub is on.
    pub(super) async fn disclose_relay_hubs(&self, ext: &mut Ext) -> Result<(), PeerError> {
        let mut apps = BTreeMap::new();
        for (app, key) in super::super::relay::app_relays_in_use(self).await? {
            if ext.get_raw(&app).is_some() {
                if let Ok(key) = key.canonical_text() {
                    apps.insert(app, key);
                }
            }
        }
        if !apps.is_empty() {
            ext.set_typed(RELAY_HUBS, &RelayHubs { v: 1, apps })?;
            if !ext.is_valid() {
                ext.remove(RELAY_HUBS);
            }
        }
        Ok(())
    }

    /// the friends' relay hubs worth collecting from: only for apps this peer uses with its
    /// relay hub on, never its own hubs, at most `MAX_FRIEND_HUBS`. read from live friend rows,
    /// so unfriending, blocking, or a profile without the entry drops them.
    pub(in crate::peer::core) async fn friend_relay_hubs(
        &self,
        snapshot: &SocialSnapshot,
    ) -> Result<Vec<PeerKey>, PeerError> {
        let mine = super::super::relay::app_relays_in_use(self).await?;
        let mut disclosed = Vec::new();
        for (_, mut value) in self.friend_rows(FRIEND_EXT, snapshot).await? {
            if let Some(value) = value.get_mut(RELAY_HUBS).map(Value::take) {
                disclosed.push(value);
            }
        }
        Ok(choose_friend_hubs(self.key(), &mine, &disclosed))
    }
}

fn choose_friend_hubs(
    me: &PeerKey,
    mine: &[(String, PeerKey)],
    disclosed: &[Value],
) -> Vec<PeerKey> {
    let apps: HashSet<_> = mine.iter().map(|(app, _)| app.as_str()).collect();
    let mut seen: HashSet<_> = mine.iter().map(|(_, key)| key.clone()).collect();
    seen.insert(me.clone());
    let mut chosen = Vec::new();
    for value in disclosed {
        if !RecordLimits::DEFAULT.contains(value) {
            continue;
        }
        let Ok(RelayHubs { v: 1, apps: hubs }) = serde_json::from_value(value.clone()) else {
            continue;
        };
        for (app, hub) in hubs {
            if chosen.len() == MAX_FRIEND_HUBS {
                return chosen;
            }
            if let (true, Ok(hub)) = (apps.contains(app.as_str()), PeerKey::parse(&hub)) {
                if seen.insert(hub.clone()) {
                    chosen.push(hub);
                }
            }
        }
    }
    chosen
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn key(byte: u8) -> PeerKey {
        crate::identity::Ed25519Signer::from_seed(&[byte; 32])
            .key()
            .clone()
    }

    fn hubs(apps: &[(&str, &PeerKey)]) -> Value {
        let apps: BTreeMap<_, _> = apps
            .iter()
            .map(|(app, key)| (app.to_string(), key.canonical_text().unwrap()))
            .collect();
        json!({ "v": 1, "apps": apps })
    }

    #[test]
    fn chooses_only_other_hubs_for_apps_in_use_within_the_cap() {
        let (me, mine) = (key(1), key(2));
        let in_use = vec![("garden".to_owned(), mine.clone())];
        let disclosed = vec![
            hubs(&[("garden", &key(3)), ("chess", &key(4))]),
            hubs(&[("garden", &mine)]),
            hubs(&[("garden", &me)]),
            hubs(&[("garden", &key(3))]),
            json!({ "v": 2, "apps": { "garden": key(5).canonical_text().unwrap() } }),
            json!({ "v": 1, "apps": { "garden": "not a key" } }),
        ];
        assert_eq!(choose_friend_hubs(&me, &in_use, &disclosed), vec![key(3)]);
        assert!(choose_friend_hubs(&me, &[], &disclosed).is_empty());
        let many: Vec<_> = (10..20)
            .map(|byte| hubs(&[("garden", &key(byte))]))
            .collect();
        assert_eq!(
            choose_friend_hubs(&me, &in_use, &many),
            vec![key(10), key(11), key(12)]
        );
    }

    #[test]
    fn skips_over_limit_entries_without_losing_later_hubs() {
        let me = key(1);
        let mine = vec![("garden".to_owned(), key(2))];
        let mut entry = hubs(&[("garden", &key(3))]);
        entry["padding"] = json!("");
        let base = crate::record::canonical_json(&entry).unwrap().len();
        entry["padding"] = json!("x".repeat(RecordLimits::DEFAULT.max_bytes - base));
        assert_eq!(
            choose_friend_hubs(&me, &mine, &[entry.clone()]),
            vec![key(3)]
        );
        entry["padding"] = json!("x".repeat(RecordLimits::DEFAULT.max_bytes - base + 1));
        assert_eq!(
            choose_friend_hubs(&me, &mine, &[entry, hubs(&[("garden", &key(4))])]),
            vec![key(4)]
        );
    }
}
