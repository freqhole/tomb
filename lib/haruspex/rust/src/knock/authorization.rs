//! authorization ports for strong knock decisions and app-owned grants.
//!
//! identity verification is intentionally absent here. implementations must
//! fail closed until a verified assertion is available.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
#[cfg(any(test, feature = "test-utils"))]
use std::collections::{HashMap, HashSet};

use crate::acl::{Caller, Role};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StrongAssertion {
    pub proof: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StrongProof {
    pub operation: String,
    pub proof: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[non_exhaustive]
pub enum StrongAuthorizationError {
    MissingProof,
    InvalidProof,
    Unavailable,
}

#[async_trait]
pub trait StrongAuthorizer: Send + Sync {
    async fn require_strong(
        &self,
        caller: &Caller,
        operation: &str,
        assertion: Option<&StrongAssertion>,
    ) -> Result<StrongProof, StrongAuthorizationError>;
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GroupResourceGrant {
    pub app: String,
    pub resource: String,
    pub role: Role,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GroupGrantPreview {
    pub group: String,
    pub resources: Vec<GroupResourceGrant>,
    pub max_role: Role,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[non_exhaustive]
pub enum GrantPreviewError {
    GroupNotFound,
    NotGroupAdmin,
    AppUnavailable,
    InvalidGrantData,
}

/// validate an app preview and report whether an offer requires strong authorization.
///
/// this does not authorize or send an offer, or apply any grant.
pub fn group_grant_requires_strong(
    group: &str,
    preview: &GroupGrantPreview,
) -> Result<bool, GrantPreviewError> {
    if group.is_empty()
        || preview.group != group
        || !preview.max_role.is_assignable()
        || preview.resources.iter().any(|grant| {
            grant.app.is_empty()
                || grant.resource.is_empty()
                || !grant.role.is_assignable()
                || grant.role > preview.max_role
        })
    {
        return Err(GrantPreviewError::InvalidGrantData);
    }
    Ok(preview.max_role.is_admin())
}

#[async_trait]
pub trait GrantPreview: Send + Sync {
    async fn preview(
        &self,
        caller: &Caller,
        group: &str,
    ) -> Result<GroupGrantPreview, GrantPreviewError>;
}

/// in-memory test double for strong authorization.
#[cfg(any(test, feature = "test-utils"))]
pub struct MemoryStrongAuthorizer {
    allowed: HashSet<(String, String)>,
}

#[cfg(any(test, feature = "test-utils"))]
impl MemoryStrongAuthorizer {
    pub fn new(allowed: impl IntoIterator<Item = (String, String)>) -> Self {
        Self {
            allowed: allowed.into_iter().collect(),
        }
    }
}

#[cfg(any(test, feature = "test-utils"))]
#[async_trait]
impl StrongAuthorizer for MemoryStrongAuthorizer {
    async fn require_strong(
        &self,
        caller: &Caller,
        operation: &str,
        assertion: Option<&StrongAssertion>,
    ) -> Result<StrongProof, StrongAuthorizationError> {
        let Some(assertion) = assertion else {
            return Err(StrongAuthorizationError::MissingProof);
        };
        if assertion.proof.is_empty()
            || !self
                .allowed
                .contains(&(caller.node_id.clone(), operation.to_string()))
        {
            return Err(StrongAuthorizationError::InvalidProof);
        }
        Ok(StrongProof {
            operation: operation.to_string(),
            proof: assertion.proof.clone(),
        })
    }
}

/// in-memory test double for group grant previews.
#[cfg(any(test, feature = "test-utils"))]
pub struct MemoryGrantPreview {
    admins: HashSet<String>,
    previews: HashMap<String, GroupGrantPreview>,
}

#[cfg(any(test, feature = "test-utils"))]
impl MemoryGrantPreview {
    pub fn new(
        admins: impl IntoIterator<Item = String>,
        previews: impl IntoIterator<Item = (String, GroupGrantPreview)>,
    ) -> Self {
        Self {
            admins: admins.into_iter().collect(),
            previews: previews.into_iter().collect(),
        }
    }
}

#[cfg(any(test, feature = "test-utils"))]
#[async_trait]
impl GrantPreview for MemoryGrantPreview {
    async fn preview(
        &self,
        caller: &Caller,
        group: &str,
    ) -> Result<GroupGrantPreview, GrantPreviewError> {
        if !self.admins.contains(&caller.node_id) {
            return Err(GrantPreviewError::NotGroupAdmin);
        }
        let preview = self
            .previews
            .get(group)
            .cloned()
            .ok_or(GrantPreviewError::GroupNotFound)?;
        group_grant_requires_strong(group, &preview)?;
        Ok(preview)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acl::Role;

    #[tokio::test]
    async fn strong_authorization_is_fail_closed() {
        let caller = Caller::new("node-a", Role::Member);
        let authorizer =
            MemoryStrongAuthorizer::new([("node-a".to_string(), "accept".to_string())]);
        assert!(matches!(
            authorizer.require_strong(&caller, "accept", None).await,
            Err(StrongAuthorizationError::MissingProof)
        ));
        assert!(matches!(
            authorizer
                .require_strong(
                    &caller,
                    "accept",
                    Some(&StrongAssertion {
                        proof: "".to_string()
                    }),
                )
                .await,
            Err(StrongAuthorizationError::InvalidProof)
        ));
        let proof = authorizer
            .require_strong(
                &caller,
                "accept",
                Some(&StrongAssertion {
                    proof: "verified".to_string(),
                }),
            )
            .await
            .unwrap();
        assert_eq!(proof.operation, "accept");
        let assertion = StrongAssertion {
            proof: "verified".to_string(),
        };
        assert!(matches!(
            authorizer
                .require_strong(&caller, "other-operation", Some(&assertion))
                .await,
            Err(StrongAuthorizationError::InvalidProof)
        ));
        let other = Caller::new("other-node", Role::Admin);
        assert!(matches!(
            authorizer
                .require_strong(&other, "accept", Some(&assertion))
                .await,
            Err(StrongAuthorizationError::InvalidProof)
        ));
    }

    #[tokio::test]
    async fn grant_preview_checks_admin_and_group() {
        let caller = Caller::new("admin-a", Role::Admin);
        let preview = MemoryGrantPreview::new(
            ["admin-a".to_string()],
            [(
                "group-a".to_string(),
                GroupGrantPreview {
                    group: "group-a".to_string(),
                    resources: vec![GroupResourceGrant {
                        app: "skein".to_string(),
                        resource: "canvas-a".to_string(),
                        role: Role::Member,
                    }],
                    max_role: Role::Member,
                },
            )],
        );
        assert_eq!(
            preview.preview(&caller, "group-a").await.unwrap().max_role,
            Role::Member
        );
        assert!(matches!(
            preview.preview(&caller, "missing").await,
            Err(GrantPreviewError::GroupNotFound)
        ));
        let outsider = Caller::new("other", Role::Admin);
        assert!(matches!(
            preview.preview(&outsider, "group-a").await,
            Err(GrantPreviewError::NotGroupAdmin)
        ));
    }

    #[test]
    fn preview_role_checks_match_shared_fixture() {
        let cases: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../fixtures/knock/group-preview.json")).unwrap();
        for case in cases {
            let group = case["group"].as_str().unwrap();
            let preview = serde_json::from_value::<GroupGrantPreview>(case["preview"].clone());
            if case["error"] == true {
                if let Ok(preview) = preview {
                    assert!(matches!(
                        group_grant_requires_strong(group, &preview),
                        Err(GrantPreviewError::InvalidGrantData)
                    ));
                }
            } else {
                assert_eq!(
                    group_grant_requires_strong(group, &preview.unwrap()).unwrap(),
                    case["requires_strong"].as_bool().unwrap()
                );
            }
        }
    }
}
