use std::{path::PathBuf, sync::Arc};

use ::iroh::{endpoint::Builder as EndpointBuilder, RelayUrl};

use crate::{
    peer::{ChangeHook, Clock, IdSource},
    social::SocialLimits,
};

use super::{BootstrapPorts, Seed};
#[cfg(feature = "test-utils")]
use crate::peer::Transport;

type ConfigurePorts = Box<dyn FnOnce(&mut BootstrapPorts) + Send + Sync>;

#[derive(Clone, Default)]
#[non_exhaustive]
pub struct BootstrapPaths {
    pub social: Option<PathBuf>,
    pub devices: Option<PathBuf>,
    pub avatars: Option<PathBuf>,
    pub seal: Option<PathBuf>,
    pub key: Option<PathBuf>,
}

#[non_exhaustive]
pub struct BootstrapOptions {
    pub data_dir: PathBuf,
    pub paths: BootstrapPaths,
    /// ignores all paths and uses in-memory adapters.
    pub memory: bool,
    /// starts with an injected seed; requires memory storage.
    pub seed: Option<Arc<dyn Seed>>,
    pub on_change: Option<ChangeHook>,
    pub clock: Option<Arc<dyn Clock>>,
    pub ids: Option<Arc<dyn IdSource>>,
    pub configure: Option<ConfigurePorts>,
    #[cfg(feature = "test-utils")]
    pub(crate) test_transport: Option<Arc<dyn Transport>>,
    /// endpoint networking options: `None` uses the public n0 relays and
    /// pkarr discovery. custom relays replace that relay list; a discovery
    /// callback replaces the n0 pkarr publisher and resolver. public relays
    /// and discovery services can observe connection metadata and published
    /// node addresses, but iroh transport content is end-to-end encrypted.
    pub relays: Option<Vec<RelayUrl>>,
    pub discovery: Option<Arc<dyn Fn(EndpointBuilder) -> EndpointBuilder + Send + Sync>>,
    /// the app's social limits over the defaults, for the opened, linked or seeded peer.
    pub limits: SocialLimits,
    /// sealed chat is enabled by default when the `seal` feature is compiled.
    pub chat: bool,
    /// the host's deletion of this device's data for `erase_device`; without one, erase is refused.
    pub wipe: Option<Arc<dyn crate::peer::WipePort>>,
    /// trusted host composition of administration and resource admission.
    pub admin_authority: Option<Arc<crate::sqlite::admin::SqliteAdminAuthority>>,
    /// the app this device runs (its app id), stated in the device's private appearance.
    pub app: Option<crate::peer::DeviceApp>,
    /// relay hub use and holding (store, policy, hosted apps); `None` leaves relays off.
    pub relay: Option<crate::peer::PeerRelayOptions>,
    /// the app profile namespaces this device discloses, over the user's profile policy.
    pub profile_disclosure: Option<crate::social::ProfilePolicy>,
    /// the store of this device's app knocks (sent and received); `admin_authority` brings its
    /// own, which this one replaces when both are set. `None` with no authority refuses knocks.
    pub knock_store: Option<Arc<dyn crate::knock::KnockStore>>,
}

impl BootstrapOptions {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            paths: BootstrapPaths::default(),
            memory: false,
            seed: None,
            on_change: None,
            clock: None,
            ids: None,
            configure: None,
            #[cfg(feature = "test-utils")]
            test_transport: None,
            relays: None,
            discovery: None,
            limits: SocialLimits::default(),
            chat: true,
            wipe: None,
            admin_authority: None,
            app: None,
            relay: None,
            profile_disclosure: None,
            knock_store: None,
        }
    }
}
