//! lychgate-admin promote and demote for [`LychgateAdmin`]: instance admin grants and the
//! identity a node id resolves to.

use uuid::Uuid;

use crate::acl::{AccessChangeSubject, Resource, Role, RoleGrant, Subject};
use crate::identity::{DeviceNode, Identity};

use super::{LychgateAdmin, LychgateAdminResponse};

impl LychgateAdmin<'_> {
    pub(super) async fn set_admin(
        &self,
        node_id: &str,
        make_admin: bool,
        now: i64,
    ) -> LychgateAdminResponse {
        let node_id = node_id.trim();
        if node_id.is_empty() {
            return LychgateAdminResponse::Error {
                message: "node_id cannot be empty".to_string(),
            };
        }

        let identity_id = if make_admin {
            match self.resolve_or_create_identity(node_id, now).await {
                Some(id) => id,
                None => {
                    return LychgateAdminResponse::Error {
                        message: "failed to resolve identity for node id".to_string(),
                    };
                }
            }
        } else {
            match self.identities.resolve_device(node_id).await {
                Ok(Some(device)) => device.identity_id,
                // never registered at all - already not admin, nothing to revoke.
                Ok(None) => {
                    return LychgateAdminResponse::AdminChanged {
                        node_id: node_id.to_string(),
                        is_admin: false,
                    };
                }
                Err(e) => {
                    return LychgateAdminResponse::Error {
                        message: format!("identity lookup failed: {e}"),
                    };
                }
            }
        };

        let result = if make_admin {
            self.grants
                .grant(RoleGrant {
                    subject: Subject::Identity { identity_id },
                    resource: Resource::instance(),
                    role: Role::Admin,
                    granted_by: self.local_node_id.clone(),
                    granted_at: now,
                    expires_at: None,
                    removed_at: None,
                })
                .await
                .map(|_| ())
        } else {
            self.grants
                .revoke(Subject::Identity { identity_id }, Resource::instance())
                .await
        };

        match result {
            Ok(()) => {
                if !make_admin {
                    if let Some(bus) = self.access_changed {
                        bus.on_access_changed(AccessChangeSubject::Identity(identity_id))
                            .await;
                    }
                }
                LychgateAdminResponse::AdminChanged {
                    node_id: node_id.to_string(),
                    is_admin: make_admin,
                }
            }
            Err(e) => LychgateAdminResponse::Error {
                message: format!("grant update failed: {e}"),
            },
        }
    }

    /// resolve `node_id`'s effective role on the instance resource and check
    /// it against `Role::Admin` - unregistered node ids are never admin.
    pub(super) async fn is_admin_node(&self, node_id: &str, now: i64) -> bool {
        let Ok(Some(device)) = self.identities.resolve_device(node_id).await else {
            return false;
        };
        matches!(
            self.evaluator
                .effective_role(device.identity_id, &Resource::instance(), &[], now, None)
                .await,
            Ok(Some(role)) if role >= Role::Admin
        )
    }

    /// resolves `node_id` to its identity, creating a fresh anonymous
    /// identity (no username) and linking the device if this is the first
    /// time the node id has been seen - the same pattern
    /// `knock::GrantOnAcceptPolicy` uses.
    async fn resolve_or_create_identity(&self, node_id: &str, now: i64) -> Option<Uuid> {
        if let Ok(Some(device)) = self.identities.resolve_device(node_id).await {
            return Some(device.identity_id);
        }

        let identity = Identity {
            id: Uuid::new_v4(),
            username: None,
            created_at: now,
            metadata: None,
            deleted_at: None,
        };
        let created = self.identities.upsert_identity(identity).await.ok()?;
        self.identities
            .add_device(DeviceNode {
                identity_id: created.id,
                node_id: node_id.to_string(),
                instance_name: None,
                created_at: now,
                last_seen_at: now,
                deleted_at: None,
            })
            .await
            .ok()?;
        Some(created.id)
    }
}
