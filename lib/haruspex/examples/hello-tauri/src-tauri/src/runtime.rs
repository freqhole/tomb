use std::path::PathBuf;

use haruspex::peer::{
    bootstrap::{open_bootstrap, BootstrapOptions},
    ChangeHook, PeerBridge,
};

pub(crate) async fn open(data_dir: PathBuf, on_change: ChangeHook) -> Result<PeerBridge, String> {
    let mut options = BootstrapOptions::new(data_dir);
    options.on_change = Some(on_change);
    open_bootstrap(options)
        .await
        .map(PeerBridge::from_bootstrap)
        .map_err(|error| error.to_string())
}
