use std::{path::PathBuf, sync::Arc};

use haruspex::peer::{
    bootstrap::{open_bootstrap, BootstrapOptions},
    ChangeHook, DeviceApp, PeerBridge, WipePort,
};

/// erase: the peer has closed, so the whole data directory goes.
struct WipeDataDir(PathBuf);

#[async_trait::async_trait]
impl WipePort for WipeDataDir {
    async fn wipe(&self) -> std::io::Result<()> {
        tokio::fs::remove_dir_all(&self.0).await
    }
}

pub(crate) async fn open(data_dir: PathBuf, on_change: ChangeHook) -> Result<PeerBridge, String> {
    let mut options = BootstrapOptions::new(data_dir.clone());
    options.app = Some(DeviceApp::new("net.freqhole.haruspex", None));
    options.on_change = Some(on_change);
    options.wipe = Some(Arc::new(WipeDataDir(data_dir)));
    open_bootstrap(options)
        .await
        .map(PeerBridge::from_bootstrap)
        .map_err(|error| error.to_string())
}
