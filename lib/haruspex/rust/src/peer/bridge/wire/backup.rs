//! bridge response types for backup and bootstrap.

use serde::Serialize;
use zod_gen::ZodGenerator;
use zod_gen_derive::ZodSchema;

use crate::{
    devices::link::NewDevicePhase,
    peer::bootstrap::{BootstrapError, BootstrapOffer, BootstrapState, ProfileField},
};

/// what a first-run shell may offer besides creating an identity.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeBootstrapCapabilities {
    #[serde(rename = "connectExisting")]
    connect_existing: bool,
    restore: bool,
}

/// the link offer a new device shows while it waits for an existing one.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeBootstrapOffer {
    text: String,
    phase: NewDevicePhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    words: Option<Vec<String>>,
}

impl From<BootstrapOffer> for BridgeBootstrapOffer {
    fn from(offer: BootstrapOffer) -> Self {
        Self {
            text: offer.text,
            phase: offer.phase,
            words: offer
                .words
                .map(|words| words.iter().map(|word| word.to_string()).collect()),
        }
    }
}

/// `bootstrap_state`: the phase, its detail, and the capabilities on every phase.
#[derive(Serialize, ZodSchema)]
#[serde(tag = "phase")]
pub(crate) enum BridgeBootstrapState {
    #[serde(rename = "checking")]
    Checking {
        capabilities: BridgeBootstrapCapabilities,
    },
    #[serde(rename = "empty")]
    Empty {
        capabilities: BridgeBootstrapCapabilities,
    },
    #[serde(rename = "creating")]
    Creating {
        capabilities: BridgeBootstrapCapabilities,
    },
    #[serde(rename = "linking")]
    Linking {
        offer: Option<BridgeBootstrapOffer>,
        capabilities: BridgeBootstrapCapabilities,
    },
    #[serde(rename = "ready")]
    Ready {
        capabilities: BridgeBootstrapCapabilities,
    },
    #[serde(rename = "failed")]
    Failed {
        error: BootstrapError,
        capabilities: BridgeBootstrapCapabilities,
    },
}

impl BridgeBootstrapState {
    pub(crate) fn new(state: BootstrapState, connect_existing: bool, restore: bool) -> Self {
        let capabilities = BridgeBootstrapCapabilities {
            connect_existing,
            restore,
        };
        match state {
            BootstrapState::Checking => Self::Checking { capabilities },
            BootstrapState::Empty => Self::Empty { capabilities },
            BootstrapState::Creating => Self::Creating { capabilities },
            BootstrapState::Linking { offer } => Self::Linking {
                offer: offer.map(Into::into),
                capabilities,
            },
            BootstrapState::Ready { .. } => Self::Ready { capabilities },
            BootstrapState::Failed { error } => Self::Failed {
                error,
                capabilities,
            },
        }
    }
}

#[cfg(feature = "backup")]
pub(crate) use models::{BridgeBackupCopyFound, BridgeBackupFile, BridgeBackupRestored};

#[cfg(feature = "backup")]
mod models {
    use std::collections::HashMap;

    use serde::Serialize;
    use serde_json::Value;
    use zod_gen::ZodGenerator;
    use zod_gen_derive::ZodSchema;

    use crate::backup::BackupScope;
    use crate::peer::{
        BackupCopies, BackupCopy, BackupCopyChanged, BackupCopyFound, BackupCopyState,
        BackupDatasetUsage, BackupEnabled, BackupExportSummary, BackupFile, BackupHubUsage,
        BackupImported, BackupPreview, BackupReason, BackupRestored, BackupState, BackupStatus,
        BackupUsage, ExportAvatar, PrfUnavailable, RecoveryCodeState, RecoveryCodeStatus,
        RestoreRefusal,
    };

    /// a copy found with a recovery code: the sealed file as unpadded base64url text, as
    /// `BridgeBackupFile` carries it, and the relay hub that held it.
    #[derive(Serialize, ZodSchema)]
    pub(crate) struct BridgeBackupCopyFound {
        file: String,
        hub: crate::identity::PeerKey,
    }

    impl From<BackupCopyFound> for BridgeBackupCopyFound {
        fn from(found: BackupCopyFound) -> Self {
            Self {
                file: crate::identity::signing::base64url_encode(&found.bytes),
                hub: found.hub,
            }
        }
    }

    /// an opened bundle; `BackupRestored` counts friends in `usize` and keeps datasets in a
    /// `BTreeMap`, neither of which has a zod schema. `serde_json` maps are sorted, so the
    /// dataset keys keep their order.
    #[derive(Serialize, ZodSchema)]
    pub(crate) struct BridgeBackupRestored {
        #[serde(rename = "identityId")]
        identity_id: String,
        #[serde(rename = "createdAt")]
        created_at: u64,
        generation: u64,
        friends: u64,
        datasets: HashMap<String, Value>,
    }

    impl From<BackupRestored> for BridgeBackupRestored {
        fn from(restored: BackupRestored) -> Self {
            Self {
                identity_id: restored.identity_id,
                created_at: restored.created_at,
                generation: restored.generation,
                friends: restored.friends as u64,
                datasets: restored.datasets.into_iter().collect(),
            }
        }
    }

    /// a sealed `.haruspex-backup` file as unpadded base64url text, so the bridge carries one
    /// bounded string instead of a json number per byte. the code is returned only when the
    /// export made it, and is shown once.
    #[derive(Serialize, ZodSchema)]
    pub(crate) struct BridgeBackupFile {
        file: String,
        #[serde(rename = "recoveryCode")]
        recovery_code: Option<String>,
        scope: BackupScope,
        summary: BackupExportSummary,
    }

    impl From<BackupFile> for BridgeBackupFile {
        fn from(file: BackupFile) -> Self {
            Self {
                file: crate::identity::signing::base64url_encode(&file.bytes),
                recovery_code: file.recovery_code,
                scope: file.scope,
                summary: file.summary,
            }
        }
    }

    pub(super) fn register_types(generator: &mut ZodGenerator) {
        generator.add_schema::<PrfUnavailable>("PrfUnavailable");
        generator.add_schema::<BackupReason>("BackupReason");
        generator.add_schema::<BackupState>("BackupState");
        generator.add_schema::<BackupStatus>("BackupStatus");
        generator.add_schema::<BackupEnabled>("BackupEnabled");
        generator.add_schema::<BackupDatasetUsage>("BackupDatasetUsage");
        generator.add_schema::<BackupHubUsage>("BackupHubUsage");
        generator.add_schema::<BackupUsage>("BackupUsage");
        generator.add_schema::<BridgeBackupRestored>("BridgeBackupRestored");
        generator.add_schema::<BackupScope>("BackupScope");
        generator.add_schema::<ExportAvatar>("ExportAvatar");
        generator.add_schema::<BackupExportSummary>("BackupExportSummary");
        generator.add_schema::<BridgeBackupFile>("BridgeBackupFile");
        generator.add_schema::<RecoveryCodeStatus>("RecoveryCodeStatus");
        generator.add_schema::<RecoveryCodeState>("RecoveryCodeState");
        generator.add_schema::<BackupImported>("BackupImported");
        generator.add_schema::<BackupPreview>("BackupPreview");
        generator.add_schema::<RestoreRefusal>("RestoreRefusal");
        generator.add_schema::<BackupCopyState>("BackupCopyState");
        generator.add_schema::<BackupCopy>("BackupCopy");
        generator.add_schema::<BackupCopies>("BackupCopies");
        generator.add_schema::<BackupCopyChanged>("BackupCopyChanged");
        generator.add_schema::<BridgeBackupCopyFound>("BridgeBackupCopyFound");
    }

    #[cfg(test)]
    mod tests {
        use serde_json::json;

        use super::*;
        use crate::identity::PeerKey;

        #[test]
        fn backup_bodies_keep_their_json() {
            let hub = PeerKey::parse(&format!("ed25519-v1:{}", "ab".repeat(32))).unwrap();
            let status = BackupStatus {
                state: BackupState::OptedOut,
                hub: Some(hub.clone()),
                last_ok_at: Some(5),
                seq: 2,
                generation: 3,
                pending: true,
                reason: Some(BackupReason::PrfUnavailable {
                    reason: PrfUnavailable::CeremonyDenied,
                }),
            };
            assert_eq!(
                serde_json::to_value(&status).unwrap(),
                json!({
                    "state": "opted_out", "hub": hub, "lastOkAt": 5, "seq": 2, "generation": 3,
                    "pending": true, "reason": { "code": "prf_unavailable", "reason": "ceremony_denied" },
                })
            );
            let enabled = BackupEnabled {
                recovery_code: None,
                status: BackupStatus {
                    state: BackupState::NoHub,
                    hub: None,
                    last_ok_at: None,
                    reason: Some(BackupReason::NoHub),
                    ..status
                },
            };
            assert_eq!(
                serde_json::to_value(&enabled).unwrap(),
                json!({ "recoveryCode": null, "status": {
                    "state": "no_hub", "hub": null, "lastOkAt": null, "seq": 2, "generation": 3,
                    "pending": true, "reason": { "code": "no_hub" },
                } })
            );
            let usage = BackupUsage {
                hubs: vec![
                    BackupHubUsage {
                        hub: hub.clone(),
                        used: 10,
                        allowed: Some(20),
                        bundle_cap: Some(30),
                        datasets: vec![BackupDatasetUsage {
                            name: "profile".into(),
                            bytes: 4,
                        }],
                    },
                    BackupHubUsage {
                        hub: hub.clone(),
                        used: 0,
                        allowed: None,
                        bundle_cap: None,
                        datasets: vec![],
                    },
                ],
            };
            assert_eq!(
                serde_json::to_value(&usage).unwrap(),
                json!({ "hubs": [
                    { "hub": hub, "used": 10, "allowed": 20, "bundleCap": 30,
                      "datasets": [{ "name": "profile", "bytes": 4 }] },
                    { "hub": hub, "used": 0, "datasets": [] },
                ] })
            );
            let restored = BackupRestored {
                identity_id: "id".into(),
                created_at: 9,
                generation: 1,
                friends: 2,
                datasets: [
                    ("b".to_string(), json!(1)),
                    ("a".to_string(), json!({ "x": [] })),
                ]
                .into_iter()
                .collect(),
            };
            assert_eq!(
                serde_json::to_string(
                    &serde_json::to_value(BridgeBackupRestored::from(restored.clone())).unwrap()
                )
                .unwrap(),
                serde_json::to_string(&serde_json::to_value(&restored).unwrap()).unwrap(),
            );
            for (state, name) in [
                (BackupState::Off, "off"),
                (BackupState::On, "on"),
                (BackupState::OptedOut, "opted_out"),
                (BackupState::NoHub, "no_hub"),
            ] {
                assert_eq!(serde_json::to_value(state).unwrap(), json!(name));
            }
            for reason in [
                BackupReason::BackupNotFound,
                BackupReason::BundleInvalid,
                BackupReason::AuthorizerNotRegistered,
                BackupReason::RulesTooNew,
                BackupReason::HubUnreachable,
                BackupReason::RecoveryCodeInvalid,
                BackupReason::BundleTooLarge,
                BackupReason::NoHub,
                BackupReason::Failed,
            ] {
                let value = serde_json::to_value(&reason).unwrap();
                assert_eq!(value, json!({ "code": reason.code() }));
                assert_eq!(
                    serde_json::from_value::<BackupReason>(value).unwrap(),
                    reason
                );
            }
        }
    }
}

pub(crate) fn register_types(generator: &mut ZodGenerator) {
    #[cfg(feature = "backup")]
    models::register_types(generator);
    generator.add_schema::<NewDevicePhase>("NewDevicePhase");
    generator.add_schema::<ProfileField>("ProfileField");
    generator.add_schema::<BootstrapError>("BootstrapError");
    generator.add_schema::<BridgeBootstrapCapabilities>("BridgeBootstrapCapabilities");
    generator.add_schema::<BridgeBootstrapOffer>("BridgeBootstrapOffer");
    generator.add_schema::<BridgeBootstrapState>("BridgeBootstrapState");
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn offer(words: Option<[&'static str; 4]>) -> BootstrapOffer {
        BootstrapOffer {
            text: "haruspex-link:abc".into(),
            phase: NewDevicePhase::ComparingCode,
            words,
        }
    }

    #[test]
    fn bootstrap_state_keeps_its_json() {
        let capabilities = json!({ "connectExisting": true, "restore": false });
        let cases = [
            (BootstrapState::Checking, json!({ "phase": "checking" })),
            (BootstrapState::Empty, json!({ "phase": "empty" })),
            (BootstrapState::Creating, json!({ "phase": "creating" })),
            (
                BootstrapState::Linking { offer: None },
                json!({ "phase": "linking", "offer": null }),
            ),
            (
                BootstrapState::Linking {
                    offer: Some(offer(None)),
                },
                json!({ "phase": "linking", "offer": offer(None) }),
            ),
            (
                BootstrapState::Linking {
                    offer: Some(offer(Some(["a", "b", "c", "d"]))),
                },
                json!({ "phase": "linking", "offer": {
                    "text": "haruspex-link:abc", "phase": "comparing_code", "words": ["a", "b", "c", "d"],
                } }),
            ),
            (
                BootstrapState::Failed {
                    error: BootstrapError::Busy,
                },
                json!({ "phase": "failed", "error": { "reason": "busy" } }),
            ),
            (
                BootstrapState::Failed {
                    error: BootstrapError::UnknownCastName {
                        name: "x".into(),
                        available: "y".into(),
                    },
                },
                json!({ "phase": "failed", "error": { "reason": "unknown_cast_name", "name": "x", "available": "y" } }),
            ),
            (
                BootstrapState::Failed {
                    error: BootstrapError::InvalidProfile {
                        field: ProfileField::Accent,
                        error: "accent_invalid".into(),
                    },
                },
                json!({ "phase": "failed", "error": {
                    "reason": "invalid_profile", "field": "accent", "error": "accent_invalid",
                } }),
            ),
        ];
        for (state, mut expected) in cases {
            expected["capabilities"] = capabilities.clone();
            let actual =
                serde_json::to_value(BridgeBootstrapState::new(state, true, false)).unwrap();
            assert_eq!(actual, expected);
        }
        assert_eq!(
            serde_json::to_value(BridgeBootstrapState::new(
                BootstrapState::Empty,
                false,
                true
            ))
            .unwrap(),
            json!({ "phase": "empty", "capabilities": { "connectExisting": false, "restore": true } }),
        );
        #[cfg(feature = "backup")]
        assert_eq!(
            serde_json::to_value(BootstrapError::RestoreRefused {
                refusal: crate::peer::RestoreRefusal::AlreadyUsed,
                detail: "x".into(),
            })
            .unwrap(),
            json!({ "reason": "restore_refused", "refusal": "already_used", "detail": "x" }),
        );
    }

    #[test]
    fn new_device_phases_keep_their_names() {
        for (phase, name) in [
            (NewDevicePhase::ShowingOffer, "showing_offer"),
            (NewDevicePhase::AwaitingRequest, "awaiting_request"),
            (NewDevicePhase::ComparingCode, "comparing_code"),
            (NewDevicePhase::AwaitingAdd, "awaiting_add"),
            (NewDevicePhase::Accepting, "accepting"),
            (NewDevicePhase::Receiving, "receiving"),
            (NewDevicePhase::Done, "done"),
            (NewDevicePhase::Failed, "failed"),
        ] {
            assert_eq!(serde_json::to_value(phase).unwrap(), json!(name));
            assert_eq!(
                serde_json::from_value::<NewDevicePhase>(json!(name)).unwrap(),
                phase
            );
        }
    }
}
