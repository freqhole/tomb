use std::sync::Arc;

use async_trait::async_trait;

use crate::{
    peer::Clock,
    social::{SenderProfile, SocialStore},
};

use super::{BootstrapError, BootstrapMaterial, BootstrapSettings};

pub struct SeedProfile {
    pub name: String,
    pub bio: String,
    pub accent: i64,
    pub status: Option<serde_json::Value>,
    pub settings: BootstrapSettings,
}

pub struct SeedStores<'a> {
    pub social: &'a Arc<dyn SocialStore>,
}

#[async_trait]
pub trait Seed: Send + Sync {
    fn secret(&self) -> [u8; 32];
    fn profile(&self) -> SeedProfile;
    async fn populate(
        &self,
        stores: &SeedStores<'_>,
        material: &BootstrapMaterial,
        local: &SenderProfile,
        clock: &Arc<dyn Clock>,
    ) -> Result<(), BootstrapError>;
}
