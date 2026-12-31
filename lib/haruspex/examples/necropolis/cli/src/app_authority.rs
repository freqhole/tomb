//! one app's admission authority over sqlite, for a relay hub or a small app host: who holds a
//! live role on the app, its policy, invites and knocks. mirrors the wall host's setup.

use std::{
    path::Path,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use haruspex::{
    acl::{
        sqlite::SqliteGrantStore, GrantStore, Resource, ResourceHost, ResourcePolicy, Role,
        RoleGrant, Subject,
    },
    api::knocks::{KnockEvents, KnockRequest},
    error::StoreError,
    identity::{
        sqlite::SqliteIdentityStore, DeviceNode, Identity, IdentityStore,
        IdentityUniqueMetadataStore, PeerKey,
    },
    peer::{
        admin::{AdminResource, AdminResourceKind},
        bootstrap::BootstrapOptions,
        SystemClock,
    },
    relay::sqlite::SqliteRelayStore,
    sqlite::admin::SqliteAdminAuthority,
};
use tokio::sync::Mutex;
use uuid::Uuid;

type Error = Box<dyn std::error::Error + Send + Sync>;

struct QuietKnocks;

impl KnockEvents for QuietKnocks {
    fn created(&self, _: &KnockRequest) {}
    fn accepted(&self, _: &KnockRequest) {}
}

pub struct AppAuthority {
    app: String,
    relay_store: Arc<SqliteRelayStore>,
    identities: SqliteIdentityStore,
    grants: SqliteGrantStore,
    commit_lock: Arc<Mutex<()>>,
}

impl AppAuthority {
    /// opens the authority's db under `dir`, gives `app` the default policy the first time, and
    /// binds it as the peer's admin authority.
    pub async fn prepare(
        options: &mut BootstrapOptions,
        dir: &Path,
        app: &str,
    ) -> Result<Self, Error> {
        let pool = haruspex::sqlite::open(dir).await?;
        let clock = options
            .clock
            .get_or_insert_with(|| Arc::new(SystemClock::new()));
        let admin = Arc::new(SqliteAdminAuthority::new(
            pool.clone(),
            vec![Self::admin_resource_for(app)],
            clock.clone(),
            Arc::new(QuietKnocks),
            None,
            Vec::new(),
        ));
        let admission = admin.admission();
        let resource = Resource::app(app);
        match admission.policy(&resource).await {
            Ok(_) => {}
            Err(StoreError::NotFound) => {
                admission
                    .set_policy(&resource, &ResourcePolicy::default())
                    .await?
            }
            Err(error) => return Err(error.into()),
        }
        let commit_lock = admin.commit_lock();
        options.admin_authority = Some(admin);
        Ok(Self {
            app: app.to_owned(),
            identities: SqliteIdentityStore::new(pool.clone()),
            grants: SqliteGrantStore::new(pool.clone()),
            relay_store: Arc::new(SqliteRelayStore::new(pool)),
            commit_lock,
        })
    }

    pub fn admin_resource_for(app: &str) -> AdminResource {
        AdminResource {
            kind: AdminResourceKind::App,
            id: app.to_owned(),
        }
    }

    pub fn admin_resource(&self) -> AdminResource {
        Self::admin_resource_for(&self.app)
    }

    /// held items in the authority's own db, for a relay hub.
    pub fn relay_store(&self) -> Arc<SqliteRelayStore> {
        self.relay_store.clone()
    }

    /// gives `key` (and its device) a live `role` on the app.
    pub async fn seed(
        &self,
        key: &PeerKey,
        device: Option<&PeerKey>,
        role: Role,
    ) -> Result<(), Error> {
        let _commit = self.commit_lock.lock().await;
        let now = i64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs())?;
        let key = key.canonical_text()?;
        let identity = match self
            .identities
            .find_by_metadata_text("peer_key", &key)
            .await?
        {
            Some(identity) if identity.deleted_at.is_none() => identity,
            Some(_) => return Err("app identity is deleted".into()),
            None => {
                let identity = Identity {
                    id: Uuid::new_v4(),
                    username: None,
                    created_at: now,
                    metadata: Some(serde_json::json!({"peer_key": key})),
                    deleted_at: None,
                };
                if !self
                    .identities
                    .compare_and_set_with_unique_metadata(None, identity.clone(), "peer_key")
                    .await?
                {
                    return Err("could not seed app identity".into());
                }
                identity
            }
        };
        let device = device.map(PeerKey::canonical_text).transpose()?;
        for node_id in
            std::iter::once(key.as_str()).chain(device.as_deref().filter(|device| *device != key))
        {
            self.identities
                .add_device(DeviceNode {
                    identity_id: identity.id,
                    node_id: node_id.to_owned(),
                    instance_name: None,
                    created_at: now,
                    last_seen_at: now,
                    deleted_at: None,
                })
                .await?;
        }
        self.grants
            .grant(RoleGrant {
                subject: Subject::Identity {
                    identity_id: identity.id,
                },
                resource: Resource::app(&self.app),
                role,
                granted_by: "necropolis".into(),
                granted_at: now,
                expires_at: None,
                removed_at: None,
            })
            .await?;
        Ok(())
    }
}
