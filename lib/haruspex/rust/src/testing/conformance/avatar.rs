use crate::peer::avatar::{hash, AvatarStore};

pub(crate) async fn run(store: &dyn AvatarStore) {
    let first = "data:image/png;base64,AA==";
    let second = "data:image/png;base64,AQ==";
    let first_hash = hash(first);
    let second_hash = hash(second);
    assert_eq!(store.get(&first_hash).await.unwrap(), None);
    store.put(&first_hash, first).await.unwrap();
    store.put(&first_hash, first).await.unwrap();
    store.put(&second_hash, second).await.unwrap();
    assert_eq!(
        store.get(&first_hash).await.unwrap().as_deref(),
        Some(first)
    );
    let keys = store.keys().await.unwrap();
    assert_eq!(keys.len(), 2);
    assert!(keys.contains(&first_hash) && keys.contains(&second_hash));
    store.delete(&first_hash).await.unwrap();
    store.delete(&first_hash).await.unwrap();
    assert_eq!(store.get(&first_hash).await.unwrap(), None);
    assert_eq!(store.keys().await.unwrap(), [second_hash]);
}
