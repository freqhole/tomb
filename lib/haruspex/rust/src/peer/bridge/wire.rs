//! typed bridge response bodies, serialized with `serde_json::to_value` and
//! registered for TypeScript generation through `peer::wire::register_types`.

pub(crate) mod backup;
pub(crate) mod chat;
pub(crate) mod notifications;
pub(crate) mod snapshot;
pub(crate) mod social;

use serde::Serialize;
use zod_gen::ZodGenerator;
use zod_gen_derive::ZodSchema;

use crate::{
    inbox::{AppEntry, AppVisibility},
    knock::{KnockDecision, KnockDirection, KnockRecord, KnockStatus},
    peer::{
        admin::{
            AdminInvite, AdminInviteOptions, AdminInvitePayload, AdminRequest, AdminRequestExpiry,
            AdminRequestTrust,
        },
        AppRegistration, ConsentRequest, JoinedApp, KnockErrorCode, LinkedHostedApp, StorageKind,
        StorageKindUsage, StorageReport,
    },
    protocol::kinds::knock::WireKnockScope,
    record::Enveloped,
    social::{AppGrantBody, ContactProfile},
};

/// `{ok: true, value}`.
#[derive(Serialize)]
pub(crate) struct Success<T> {
    ok: bool,
    value: T,
}

impl<T> Success<T> {
    pub(crate) fn new(value: T) -> Self {
        Self { ok: true, value }
    }
}

/// a typed failure with `ok: false` after its own fields.
#[derive(Serialize)]
pub(crate) struct Failure<E> {
    #[serde(flatten)]
    error: E,
    ok: bool,
}

impl<E> Failure<E> {
    pub(crate) fn new(error: E) -> Self {
        Self { error, ok: false }
    }
}

/// a knock decision as the bridge sends it; `at` is unix millis.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeKnockDecision {
    #[serde(rename = "byNodeId")]
    by_node_id: String,
    outcome: KnockStatus,
    #[serde(rename = "grantedRole")]
    granted_role: Option<String>,
    at: i64,
}

impl From<&KnockDecision> for BridgeKnockDecision {
    fn from(decision: &KnockDecision) -> Self {
        Self {
            by_node_id: decision.by_node_id.clone(),
            outcome: decision.outcome,
            granted_role: decision.granted_role.clone(),
            at: decision.at.saturating_mul(1000),
        }
    }
}

/// a knock as the bridge sends it; times are unix millis and only the outbound app id is projected.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeKnockRecord {
    id: String,
    #[serde(rename = "nodeId")]
    node_id: String,
    direction: KnockDirection,
    scope: WireKnockScope,
    message: String,
    status: KnockStatus,
    #[serde(rename = "createdAt")]
    created_at: i64,
    #[serde(rename = "processedAt")]
    processed_at: Option<i64>,
    #[serde(rename = "processedBy")]
    processed_by: Option<String>,
    decisions: Vec<BridgeKnockDecision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) trust: Option<AdminRequestTrust>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) profile: Option<ContactProfile>,
}

impl From<&KnockRecord> for BridgeKnockRecord {
    fn from(row: &KnockRecord) -> Self {
        Self {
            id: row.id.to_string(),
            node_id: row.node_id.clone(),
            direction: row.direction,
            scope: WireKnockScope::from_store(row.scope.clone()),
            message: row.message.clone(),
            status: row.status,
            created_at: row.created_at.saturating_mul(1000),
            processed_at: row.processed_at.map(|at| at.saturating_mul(1000)),
            processed_by: row.processed_by.clone(),
            decisions: row.decisions.iter().map(Into::into).collect(),
            app: if row.direction == KnockDirection::Outbound {
                row.metadata
                    .as_ref()
                    .and_then(|metadata| metadata["app"].as_str())
                    .map(str::to_owned)
            } else {
                None
            },
            trust: None,
            profile: None,
        }
    }
}

/// a pending app consent request.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeConsentRequest {
    id: String,
    app: String,
    reason: String,
    read: Vec<String>,
    write: Vec<String>,
    expires: String,
    status: String,
    relay: bool,
}

impl From<ConsentRequest> for BridgeConsentRequest {
    fn from(request: ConsentRequest) -> Self {
        Self {
            id: request.id,
            app: request.app,
            reason: request.reason,
            read: request.read,
            write: request.write,
            expires: request.expires.into(),
            status: request.status.into(),
            relay: request.relay,
        }
    }
}

/// the `consent_request` value.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeConsentPending {
    id: String,
    status: String,
}

impl BridgeConsentPending {
    pub(crate) fn new(id: String) -> Self {
        Self {
            id,
            status: "pending".into(),
        }
    }
}

/// `snapshot.access`.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeAccess {
    #[serde(rename = "knocksIn")]
    pub(crate) knocks_in: Vec<BridgeKnockRecord>,
    #[serde(rename = "knocksOut")]
    pub(crate) knocks_out: Vec<BridgeKnockRecord>,
    pub(crate) consent: Vec<BridgeConsentRequest>,
    #[serde(rename = "appGrants")]
    pub(crate) app_grants: Vec<Enveloped<AppGrantBody>>,
    #[serde(rename = "joinedApps")]
    pub(crate) joined_apps: Vec<JoinedApp>,
}

/// one `snapshot.registeredApps` entry: local registry display metadata only.
#[derive(Serialize, ZodSchema)]
pub(crate) struct BridgeRegisteredApp {
    app: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    visibility: Option<AppVisibility>,
}

impl From<&AppEntry> for BridgeRegisteredApp {
    fn from(entry: &AppEntry) -> Self {
        Self {
            app: entry.app.clone(),
            name: entry.name.clone(),
            icon: entry.icon.clone(),
            visibility: entry.visibility,
        }
    }
}

pub(crate) fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<KnockErrorCode>("KnockErrorCode");
    generator.add_schema::<BridgeKnockDecision>("BridgeKnockDecision");
    generator.add_schema::<BridgeKnockRecord>("BridgeKnockRecord");
    generator.add_schema::<BridgeConsentRequest>("BridgeConsentRequest");
    generator.add_schema::<BridgeConsentPending>("BridgeConsentPending");
    generator.add_schema::<BridgeAccess>("BridgeAccess");
    generator.add_schema::<JoinedApp>("JoinedApp");
    generator.add_schema::<LinkedHostedApp>("LinkedHostedApp");
    generator.add_schema::<BridgeRegisteredApp>("BridgeRegisteredApp");
    generator.add_schema::<AppRegistration>("AppRegistration");
    generator.add_schema::<AdminInvite>("AdminInvite");
    generator.add_schema::<AdminInviteOptions>("AdminInviteOptions");
    generator.add_schema::<AdminInvitePayload>("AdminInvitePayload");
    generator.add_schema::<AdminRequest>("AdminRequest");
    generator.add_schema::<AdminRequestExpiry>("AdminRequestExpiry");
    generator.add_schema::<AdminRequestTrust>("AdminRequestTrust");
    generator.add_schema::<StorageKind>("StorageKind");
    generator.add_schema::<StorageKindUsage>("StorageKindUsage");
    generator.add_schema::<StorageReport>("StorageReport");
    notifications::register_types(generator);
    backup::register_types(generator);
    chat::register_types(generator);
    social::register_types(generator);
    snapshot::register_types(generator);
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use uuid::Uuid;

    use super::*;
    use crate::knock::KnockScope;

    fn record(processed: bool) -> KnockRecord {
        KnockRecord {
            id: Uuid::nil(),
            node_id: "node".into(),
            direction: KnockDirection::Inbound,
            scope: KnockScope::Resource {
                resource_id: "app".into(),
                requested_role: None,
            },
            message: "hi".into(),
            status: if processed {
                KnockStatus::Accepted
            } else {
                KnockStatus::Pending
            },
            created_at: 2,
            processed_at: processed.then_some(3),
            processed_by: processed.then(|| "me".into()),
            decisions: if processed {
                vec![KnockDecision {
                    by_node_id: "me".into(),
                    outcome: KnockStatus::Accepted,
                    granted_role: None,
                    at: 3,
                }]
            } else {
                Vec::new()
            },
            metadata: Some(json!({ "app": "app" })),
        }
    }

    #[test]
    fn joined_apps_project_the_app_of_an_outbound_knock() {
        let mut pending = record(false);
        pending.direction = KnockDirection::Outbound;
        pending.metadata = Some(json!({ "app": "wall", "private": "not projected" }));
        let wire = serde_json::to_value(BridgeKnockRecord::from(&pending)).unwrap();
        assert_eq!(wire["app"], "wall");
        assert!(wire.get("metadata").is_none());
    }

    #[test]
    fn knock_records_keep_their_bridge_shape() {
        let pending = serde_json::to_value(BridgeKnockRecord::from(&record(false))).unwrap();
        assert_eq!(
            pending,
            json!({
                "id": Uuid::nil().to_string(), "nodeId": "node", "direction": "inbound",
                "scope": { "kind": "resource", "resourceId": "app" }, "message": "hi",
                "status": "pending", "createdAt": 2000, "processedAt": null, "processedBy": null,
                "decisions": [],
            })
        );
        let done = serde_json::to_value(BridgeKnockRecord::from(&record(true))).unwrap();
        assert_eq!(done["processedAt"], json!(3000));
        assert_eq!(done["processedBy"], json!("me"));
        assert_eq!(
            done["decisions"],
            json!([{ "byNodeId": "me", "outcome": "accepted", "grantedRole": null, "at": 3000 }])
        );
    }

    #[test]
    fn registered_apps_omit_absent_display_fields() {
        let mut entry = AppEntry::new("app", "App", 1);
        let bare = serde_json::to_value(BridgeRegisteredApp::from(&entry)).unwrap();
        assert_eq!(bare, json!({ "app": "app", "name": "App" }));
        entry.icon = Some("data:image/png;base64,AA".into());
        entry.visibility = Some(AppVisibility::InviteOnly);
        let full = serde_json::to_value(BridgeRegisteredApp::from(&entry)).unwrap();
        assert_eq!(
            full,
            json!({
                "app": "app", "name": "App", "icon": "data:image/png;base64,AA",
                "visibility": "invite_only",
            })
        );
    }
}
