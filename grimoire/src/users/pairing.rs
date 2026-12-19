//! thin grimoire adapter for the haruspex player-pairing desk.

use crate::database;
use crate::users::accounts::user_from_account;
use crate::users::models::User;
use haruspex::acl::Role;
use haruspex::auth::sqlite::SqliteAuthStore;
use haruspex::device::sqlite::SqliteDeviceStore;
use haruspex::error::StoreError;
use haruspex::invite::sqlite::SqliteInviteStore;
use haruspex::invite::{InviteCode, PairRefusal, PairingDesk};

pub async fn pair(
    node_id: &str,
    code: &str,
    display_name: &str,
    now: i64,
) -> Result<(User, Role, bool), PairRefusal> {
    let pool = database::haruspex_pool()
        .await
        .map_err(PairRefusal::Store)?;
    let invites = SqliteInviteStore::new(pool.clone());
    let devices = SqliteDeviceStore::new(pool.clone());
    let auth = SqliteAuthStore::new(pool);
    let desk = PairingDesk::new(&invites, &devices, &auth);
    desk.pair(node_id, code, display_name, now)
        .await
        .map(|paired| {
            (
                user_from_account(paired.account),
                paired.grants_role,
                paired.spent_admin_bootstrap,
            )
        })
}

pub async fn current_code(hint: Option<&str>, now: i64) -> Result<InviteCode, StoreError> {
    let pool = database::haruspex_pool().await?;
    let invites = SqliteInviteStore::new(pool.clone());
    let devices = SqliteDeviceStore::new(pool.clone());
    let auth = SqliteAuthStore::new(pool);
    let desk = PairingDesk::new(&invites, &devices, &auth);
    desk.current_code(hint, now).await
}

pub async fn new_code(role: Role, max_uses: i64, now: i64) -> Result<InviteCode, StoreError> {
    let pool = database::haruspex_pool().await?;
    let invites = SqliteInviteStore::new(pool.clone());
    let devices = SqliteDeviceStore::new(pool.clone());
    let auth = SqliteAuthStore::new(pool);
    let desk = PairingDesk::new(&invites, &devices, &auth);
    desk.new_code(role, max_uses, now).await
}
