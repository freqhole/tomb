use crate::record::{ExtRegistry, RecordLimits};
use crate::social::{
    authorize, AppGrantBody, AuthorizationDecision, AuthorizationPolicy, Caller, Scope, Verb,
};

use super::{InboxItem, InboxQuery, InboxStore, InboxStoreError};

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum InboxReadError {
    Denied,
    NeedsPrompt,
    Store(InboxStoreError),
}

/// the caller and authorization data must come from trusted app-owned providers.
// public signature; a params struct is listed for a later api change.
#[allow(clippy::too_many_arguments)]
pub async fn list_inbox_authorized(
    caller: &Caller,
    query: &InboxQuery,
    now: i64,
    policy: &AuthorizationPolicy,
    grants: &[AppGrantBody],
    registry: &ExtRegistry,
    limits: RecordLimits,
    store: &dyn InboxStore,
) -> Result<Vec<InboxItem>, InboxReadError> {
    let check =
        |scope: &Scope| match authorize(policy, grants, registry, caller, scope, Verb::Read, now) {
            AuthorizationDecision::Allow => Ok(()),
            AuthorizationDecision::Deny => Err(InboxReadError::Denied),
            AuthorizationDecision::NeedsPrompt => Err(InboxReadError::NeedsPrompt),
        };
    check(&Scope::Dataset {
        name: "inbox".to_owned(),
    })?;
    let items = store.list(query).await.map_err(InboxReadError::Store)?;
    for item in &items {
        item.validate_with_policy(limits, registry)
            .map_err(|_| InboxReadError::Store(InboxStoreError::InvalidItem))?;
        for (namespace, _) in item.ext.namespaces() {
            check(&Scope::ExtNamespace {
                namespace: namespace.clone(),
            })?;
        }
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inbox::MemoryInboxStore;
    use crate::social::{ScopedVerb, UnlistedAppPolicy};

    #[tokio::test]
    async fn read_requires_dataset_and_each_namespace_grant() {
        let value: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/inbox/item-record.json")).unwrap();
        let item: InboxItem = serde_json::from_value(value).unwrap();
        let store = MemoryInboxStore::new();
        store.insert_received(&item).await.unwrap();
        let caller = Caller::new("reader");
        let policy = AuthorizationPolicy {
            unlisted: UnlistedAppPolicy::Deny,
            ..Default::default()
        };
        let registry = ExtRegistry::standard();
        let query = InboxQuery {
            app: None,
            states: None,
            limit: 10,
        };
        let dataset = Scope::Dataset {
            name: "inbox".into(),
        };
        let namespace = Scope::ExtNamespace {
            namespace: "app.future".into(),
        };
        let mut grants = vec![AppGrantBody::new(
            "reader",
            vec![ScopedVerb::new(dataset, Verb::Read)],
            1,
            None,
        )];
        assert_eq!(
            list_inbox_authorized(
                &caller,
                &query,
                100,
                &policy,
                &grants,
                &registry,
                RecordLimits::default(),
                &store
            )
            .await,
            Err(InboxReadError::Denied)
        );
        grants.push(AppGrantBody::new(
            "reader",
            vec![ScopedVerb::new(namespace, Verb::Read)],
            1,
            None,
        ));
        assert_eq!(
            list_inbox_authorized(
                &caller,
                &query,
                100,
                &policy,
                &grants,
                &registry,
                RecordLimits::default(),
                &store
            )
            .await,
            Ok(vec![item])
        );
        assert_eq!(
            list_inbox_authorized(
                &Caller::new("other"),
                &query,
                100,
                &policy,
                &grants,
                &registry,
                RecordLimits::default(),
                &store
            )
            .await,
            Err(InboxReadError::Denied)
        );
    }

    #[tokio::test]
    async fn read_uses_caller_selected_record_limits() {
        let mut value: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/inbox/item-record.json")).unwrap();
        value["future_field"] = serde_json::json!({ "payload": "x".repeat(70_000) });
        let registry = ExtRegistry::standard();
        let allowed = RecordLimits::new(80_000, 8);
        let item = InboxItem::from_value_with_policy(value, allowed, &registry).unwrap();
        let store = MemoryInboxStore::new();
        store.insert_received(&item).await.unwrap();
        let caller = Caller::new("reader");
        let policy = AuthorizationPolicy {
            unlisted: UnlistedAppPolicy::Deny,
            ..Default::default()
        };
        let grants = [AppGrantBody::new(
            "reader",
            vec![
                ScopedVerb::new(
                    Scope::Dataset {
                        name: "inbox".into(),
                    },
                    Verb::Read,
                ),
                ScopedVerb::new(
                    Scope::ExtNamespace {
                        namespace: "app.future".into(),
                    },
                    Verb::Read,
                ),
            ],
            1,
            None,
        )];
        let query = InboxQuery {
            app: None,
            states: None,
            limit: 10,
        };
        assert_eq!(
            list_inbox_authorized(
                &caller, &query, 100, &policy, &grants, &registry, allowed, &store
            )
            .await,
            Ok(vec![item])
        );
        assert_eq!(
            list_inbox_authorized(
                &caller,
                &query,
                100,
                &policy,
                &grants,
                &registry,
                RecordLimits::default(),
                &store
            )
            .await,
            Err(InboxReadError::Store(InboxStoreError::InvalidItem))
        );
        assert_eq!(
            list_inbox_authorized(
                &caller,
                &query,
                100,
                &policy,
                &grants,
                &registry,
                RecordLimits::new(69_000, 8),
                &store
            )
            .await,
            Err(InboxReadError::Store(InboxStoreError::InvalidItem))
        );
    }
}
