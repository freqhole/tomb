//! the seal store conformance suite: one snapshot per device, replaced by every save.

use crate::seal::SealStore;

pub(crate) async fn run_store_suite(store: &dyn SealStore) {
    let load = |device| async move { store.load(device).await.unwrap() };
    assert_eq!(load("a").await, None, "an unknown device has no state");
    store.delete("a").await.unwrap();
    store.save("a", &[1, 2, 3], 1).await.unwrap();
    store.save("b", &[9], 1).await.unwrap();
    assert_eq!(load("a").await, Some(vec![1, 2, 3]));
    store.save("a", &[4], 2).await.unwrap();
    assert_eq!(
        load("a").await,
        Some(vec![4]),
        "a save replaces the previous snapshot"
    );
    store.delete("a").await.unwrap();
    assert_eq!(load("a").await, None, "a deleted snapshot is gone");
    assert_eq!(
        load("b").await,
        Some(vec![9]),
        "deleting one device leaves the others"
    );
}
