//! release policy at the receiving boundary. a reported agent never grants authority.

use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
};

use serde::Serialize;

use crate::{
    identity::PeerKey,
    peer::Stream,
    protocol::{negotiate, Capabilities, CoreMessage},
    version::{evaluate_peer, OnUnknown, Semver, Verdict},
};

use crate::peer::core::{frame, relay::local_capabilities, Context};

#[derive(Debug, Serialize, zod_gen_derive::ZodSchema)]
#[serde(tag = "kind")]
#[non_exhaustive]
pub enum VersionNotice {
    #[serde(rename = "deprecated")]
    Deprecated,
    #[serde(rename = "update-required")]
    UpdateRequired { min: Semver },
}

#[derive(Default)]
pub(in crate::peer::core) struct Versions {
    observed: Mutex<HashSet<PeerKey>>,
    verdicts: Mutex<HashMap<PeerKey, Verdict>>,
}

impl Versions {
    pub(in crate::peer::core) fn needs_observation(&self, peer: &PeerKey) -> bool {
        !self.observed.lock().unwrap().contains(peer)
    }

    pub(in crate::peer::core) fn notices(&self) -> HashMap<PeerKey, VersionNotice> {
        self.verdicts
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(peer, verdict)| {
                let notice = match verdict {
                    Verdict::Deprecated { .. } => VersionNotice::Deprecated,
                    Verdict::UpdateRequired { min, .. } => {
                        VersionNotice::UpdateRequired { min: min.clone() }
                    }
                    Verdict::Ok | Verdict::Unknown { .. } => return None,
                };
                Some((peer.clone(), notice))
            })
            .collect()
    }
}

impl Context {
    pub(in crate::peer::core) fn observe_version(&self, peer: &PeerKey, remote: &Capabilities) {
        self.versions.observed.lock().unwrap().insert(peer.clone());
        let Some(policy) = self.options.version_policy.as_ref() else {
            return;
        };
        let agreed = negotiate(
            Some(&local_capabilities(self).features),
            Some(&remote.features),
        );
        let verdict = evaluate_peer(remote.agent.as_ref(), &agreed, policy);
        let mut verdicts = self.versions.verdicts.lock().unwrap();
        if verdicts.get(peer) != Some(&verdict) {
            let minimum = match &verdict {
                Verdict::UpdateRequired { min, .. } => Some(min.to_string()),
                _ => None,
            };
            verdicts.insert(peer.clone(), verdict);
            drop(verdicts);
            if let Some(version) = minimum {
                use crate::peer::core::notifications::{entry, person};
                let mut row = entry(
                    "security",
                    &format!(
                        "version:{}:{version}",
                        peer.canonical_text().unwrap_or_default()
                    ),
                    self.options.clock.now().get(),
                    Some(person(peer, None)),
                    "policy-update-required-detail",
                );
                row.summary
                    .values
                    .insert("version".to_owned(), version.into());
                self.add_inbox_entry(row);
            } else {
                self.changed();
            }
        }
    }

    pub(in crate::peer::core) async fn refuses_version(
        &self,
        from: &PeerKey,
        kind: &str,
        stream: &dyn Stream,
        silent: bool,
    ) -> bool {
        if matches!(kind, "hello" | "hello-ok" | "haruspex:device-ops" | "error") {
            return false;
        }
        let verdict = self.versions.verdicts.lock().unwrap().get(from).cloned();
        let min = match verdict {
            Some(Verdict::UpdateRequired { min, .. }) => Some(min),
            Some(Verdict::Unknown {
                action: OnUnknown::Deny,
            }) => None,
            _ => return false,
        };
        if !silent {
            let release = match &min {
                Some(min) => format!("a release below {min}"),
                None => "a peer that reports no release".to_owned(),
            };
            self.finding(
                "version_refused",
                format!("a {kind} from {release} was refused"),
            );
            if let Some(min) = min {
                let reply = CoreMessage::Error {
                    v: 1,
                    code: "update_required".to_owned(),
                    message: min.to_string(),
                };
                match frame::encode(&reply) {
                    Ok(frame) => {
                        if let Err(error) = stream.send(frame).await {
                            tracing::debug!(%error, "could not send the release refusal");
                        }
                    }
                    Err(error) => self.finding("inbound_error", error),
                }
            }
        }
        true
    }
}
