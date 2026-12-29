//! bounded local storage for authenticated content that cannot yet be applied.

use std::sync::Mutex;

use serde::{de::DeserializeOwned, Deserialize, Serialize};

use crate::{
    identity::PeerKey,
    peer::core::{groups, timers::Timer, Cancel, Context, PeerError},
    record::RecordLimits,
    social::{OpaqueSocialRecord, SocialTransaction, UnixMillis},
};

use super::{
    content::{ChatContent, Kind},
    records::corrupt,
};

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
pub(super) const CHAT_WAITING_PER_TARGET: usize = 32;
pub(super) const CHAT_WAITING_PER_SENDER: usize = 256;
pub(super) const CHAT_WAITING_TOTAL: usize = 4096;
pub(super) const CHAT_WAITING_MS: i64 = 60 * DAY_MS;
pub(super) const CHAT_UNKNOWN_TOTAL: usize = 512;
pub(super) const CHAT_UNKNOWN_BYTES: usize = 1024 * 1024;
pub(super) const CHAT_UNKNOWN_MS: i64 = 30 * DAY_MS;
const WAITING: &str = "chat_waiting";
const UNKNOWN: &str = "chat_unknown";

#[derive(Default)]
pub(super) struct Expiry(Mutex<Option<(UnixMillis, Cancel)>>);

impl Expiry {
    pub(super) fn arm(&self, ctx: &Context, at: i64) {
        let (Ok(at), Some(ctx)) = (UnixMillis::new(at), ctx.weak.upgrade()) else {
            return;
        };
        let mut pending = self.0.lock().unwrap();
        if pending.as_ref().is_some_and(|(earlier, _)| *earlier <= at) {
            return;
        }
        if let Some((_, cancel)) = pending.replace((at, ctx.schedule(at, Timer::ChatBacklog(at)))) {
            cancel.cancel();
        }
    }

    fn fired(&self, at: UnixMillis) -> bool {
        let mut pending = self.0.lock().unwrap();
        if pending.as_ref().is_some_and(|(due, _)| *due == at) {
            pending.take();
            true
        } else {
            false
        }
    }
}

impl Drop for Expiry {
    fn drop(&mut self) {
        if let Some((_, cancel)) = self.0.get_mut().unwrap().take() {
            cancel.cancel();
        }
    }
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Scope {
    pub(super) sender: PeerKey,
    pub(super) peer: PeerKey,
    pub(super) conversation: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Unknown {
    pub(super) scope: Scope,
    pub(super) id: String,
    pub(super) body: String,
    pub(super) bytes: usize,
    pub(super) version: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Waiting {
    pub(super) scope: Scope,
    pub(super) id: String,
    pub(super) target: String,
    #[serde(with = "encoded_content")]
    pub(super) content: ChatContent,
}

type Kept<T> = (OpaqueSocialRecord, T);
type Slots<T> = (Vec<Kept<T>>, Vec<OpaqueSocialRecord>, usize);

mod encoded_content {
    use serde::{Deserialize, Deserializer, Serializer};

    use super::ChatContent;

    pub(super) fn serialize<S: Serializer>(
        content: &ChatContent,
        sink: S,
    ) -> Result<S::Ok, S::Error> {
        let json = serde_json::to_string(content).map_err(serde::ser::Error::custom)?;
        sink.serialize_str(&json)
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(
        source: D,
    ) -> Result<ChatContent, D::Error> {
        serde_json::from_str(&String::deserialize(source)?).map_err(serde::de::Error::custom)
    }
}

async fn load<T: DeserializeOwned>(
    tx: &mut dyn SocialTransaction,
    kind: &str,
    ttl: i64,
    now: UnixMillis,
) -> Result<Slots<T>, PeerError> {
    let mut live = Vec::new();
    let mut free = Vec::new();
    let mut evicted = 0;
    let mut rows = tx.list_opaque(kind, RecordLimits::DEFAULT).await?;
    rows.sort_by(|a, b| (a.updated_at, a.id.as_str()).cmp(&(b.updated_at, b.id.as_str())));
    for row in rows {
        if row.v != 1 {
            return Err(corrupt(row.id.as_str(), "unsupported chat backlog version"));
        }
        if row.deleted_at.is_some() {
            free.push(row);
        } else if now.get().saturating_sub(row.updated_at) >= ttl {
            clear(tx, &row, now).await?;
            let mut next = row;
            next.revision += 1;
            free.push(next);
            evicted += 1;
        } else {
            let body = serde_json::from_value(row.value.clone())
                .map_err(|_| corrupt(row.id.as_str(), "invalid chat backlog record"))?;
            live.push((row, body));
        }
    }
    Ok((live, free, evicted))
}

pub(super) async fn clear(
    tx: &mut dyn SocialTransaction,
    row: &OpaqueSocialRecord,
    at: UnixMillis,
) -> Result<(), PeerError> {
    groups::put_record(
        tx,
        &row.record_kind,
        row.id.as_str(),
        &(),
        Some(row),
        at,
        true,
    )
    .await
}

// the opaque store has no physical delete. reuse slots so tombstones cannot grow without bound;
// the logical keys are (conversation, content id) and, for waiting, (conversation, target id).
async fn save<T: Serialize>(
    tx: &mut dyn SocialTransaction,
    kind: &str,
    slots: usize,
    body: &T,
    slot: Option<&OpaqueSocialRecord>,
    now: UnixMillis,
) -> Result<(), PeerError> {
    let id = slot.map_or_else(|| format!("{slots:04x}"), |row| row.id.as_str().to_owned());
    groups::put_record(tx, kind, &id, body, slot, now, false).await
}

pub(super) async fn keep_unknown(
    tx: &mut dyn SocialTransaction,
    item: &Unknown,
    now: UnixMillis,
) -> Result<usize, PeerError> {
    let (live, mut free, mut evicted) = load::<Unknown>(tx, UNKNOWN, CHAT_UNKNOWN_MS, now).await?;
    if live
        .iter()
        .any(|(_, prior)| prior.id == item.id && prior.scope == item.scope)
    {
        return Ok(evicted);
    }
    let slots = live.len() + free.len();
    let mut count = live.len() + 1;
    let mut bytes = live.iter().map(|(_, prior)| prior.bytes).sum::<usize>() + item.bytes;
    for (mut row, prior) in live {
        if count <= CHAT_UNKNOWN_TOTAL && bytes <= CHAT_UNKNOWN_BYTES {
            break;
        }
        clear(tx, &row, now).await?;
        row.revision += 1;
        free.push(row);
        count -= 1;
        bytes -= prior.bytes;
        evicted += 1;
    }
    save(tx, UNKNOWN, slots, item, free.last(), now).await?;
    Ok(evicted)
}

pub(super) async fn keep_waiting(
    tx: &mut dyn SocialTransaction,
    item: &Waiting,
    now: UnixMillis,
) -> Result<usize, PeerError> {
    let (live, free, mut evicted) = load::<Waiting>(tx, WAITING, CHAT_WAITING_MS, now).await?;
    if live
        .iter()
        .any(|(_, prior)| prior.id == item.id && prior.scope == item.scope)
    {
        return Ok(evicted);
    }
    let slots = live.len() + free.len();
    let same_thread = |prior: &Waiting| prior.scope.conversation == item.scope.conversation;
    let same_target = |prior: &Waiting| prior.target == item.target;
    let same_sender =
        |prior: &Waiting| same_thread(prior) && prior.scope.sender == item.scope.sender;
    let mut slot = None;
    let mut evictions = Vec::new();
    if matches!(item.content.kind, Kind::Read { .. }) {
        if let Some((row, prior)) = live.iter().find(|(_, prior)| {
            same_sender(prior) && matches!(prior.content.kind, Kind::Read { .. })
        }) {
            if (prior.content.at, &prior.content.nonce) >= (item.content.at, &item.content.nonce) {
                return Ok(evicted);
            }
            slot = Some(row);
        }
    }
    for (limit, predicate) in [
        (
            CHAT_WAITING_PER_TARGET,
            &same_target as &dyn Fn(&Waiting) -> bool,
        ),
        (CHAT_WAITING_PER_SENDER, &same_sender),
        (CHAT_WAITING_TOTAL, &|_: &Waiting| true),
    ] {
        let mut matching = live.iter().filter(|(row, item)| {
            slot != Some(row) && !evictions.contains(&row) && predicate(item)
        });
        if let Some((oldest, _)) = matching.next() {
            if matching.count() + 1 >= limit {
                evictions.push(oldest);
            }
        }
    }
    if slot.is_none() {
        slot = evictions.pop();
        evicted += usize::from(slot.is_some());
    }
    for row in evictions {
        clear(tx, row, now).await?;
        evicted += 1;
    }
    save(tx, WAITING, slots, item, slot.or(free.last()), now).await?;
    Ok(evicted)
}

pub(super) async fn take_mutations(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    target: &str,
    now: UnixMillis,
) -> Result<(Vec<Waiting>, usize), PeerError> {
    let (live, _, evicted) = load::<Waiting>(tx, WAITING, CHAT_WAITING_MS, now).await?;
    let mut matching = Vec::new();
    for (row, item) in live {
        if item.scope.conversation == thread
            && item.target == target
            && matches!(
                item.content.kind,
                Kind::React { .. } | Kind::Edit { .. } | Kind::Delete { .. }
            )
        {
            clear(tx, &row, now).await?;
            matching.push(item);
        }
    }
    matching
        .sort_by(|a, b| (a.content.at, &a.content.nonce).cmp(&(b.content.at, &b.content.nonce)));
    Ok((matching, evicted))
}

pub(super) async fn discard_target(
    tx: &mut dyn SocialTransaction,
    thread: &str,
    target: &str,
    now: UnixMillis,
) -> Result<usize, PeerError> {
    let (live, _, mut evicted) = load::<Waiting>(tx, WAITING, CHAT_WAITING_MS, now).await?;
    for (row, item) in live {
        if item.scope.conversation == thread && item.target == target {
            clear(tx, &row, now).await?;
            evicted += 1;
        }
    }
    Ok(evicted)
}

pub(super) async fn sweep(ctx: &Context) -> Result<Vec<Kept<Unknown>>, PeerError> {
    let now = ctx.options.clock.now();
    let (unknown, next, evicted) = in_tx!(ctx, |tx| {
        let (unknown, _, unknown_evicted) =
            load::<Unknown>(tx, UNKNOWN, CHAT_UNKNOWN_MS, now).await?;
        let (waiting, _, waiting_evicted) =
            load::<Waiting>(tx, WAITING, CHAT_WAITING_MS, now).await?;
        let next = unknown
            .first()
            .map(|(row, _)| row.updated_at + CHAT_UNKNOWN_MS)
            .into_iter()
            .chain(
                waiting
                    .first()
                    .map(|(row, _)| row.updated_at + CHAT_WAITING_MS),
            )
            .min();
        Ok::<_, PeerError>((unknown, next, unknown_evicted + waiting_evicted))
    })?;
    if let Some(next) = next {
        ctx.chat.expiry.arm(ctx, next);
    }
    report_evictions(evicted);
    Ok(unknown)
}

pub(in crate::peer::core) async fn expire(ctx: &Context, at: UnixMillis) -> Result<(), PeerError> {
    if ctx.chat.expiry.fired(at) {
        sweep(ctx).await?;
    }
    Ok(())
}

pub(super) fn report_evictions(count: usize) {
    if count > 0 {
        tracing::debug!(
            count,
            "deferred chat items expired or exceeded storage bounds"
        );
    }
}

pub(super) async fn mark_checked(
    tx: &mut dyn SocialTransaction,
    row: &OpaqueSocialRecord,
    mut item: Unknown,
    version: &str,
) -> Result<(), PeerError> {
    item.version = version.to_owned();
    let original = UnixMillis::new(row.updated_at).map_err(PeerError::Invalid)?;
    save(tx, UNKNOWN, 0, &item, Some(row), original).await
}

#[cfg(feature = "test-utils")]
pub(super) async fn scenario_counts(
    tx: &mut dyn SocialTransaction,
) -> Result<(usize, std::collections::BTreeMap<String, usize>), PeerError> {
    let unknown = tx.list_opaque(UNKNOWN, RecordLimits::DEFAULT).await?;
    let waiting = tx.list_opaque(WAITING, RecordLimits::DEFAULT).await?;
    let mut targets = std::collections::BTreeMap::new();
    for row in waiting.into_iter().filter(|row| row.deleted_at.is_none()) {
        let item: Waiting = serde_json::from_value(row.value)?;
        *targets.entry(item.target).or_default() += 1;
    }
    Ok((
        unknown
            .iter()
            .filter(|row| row.deleted_at.is_none())
            .count(),
        targets,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        identity::{signing::base64url_encode, Ed25519Signer},
        social::{MemorySocialStore, SocialStore},
    };

    fn scope() -> Scope {
        Scope {
            sender: Ed25519Signer::from_seed(&[1; 32]).key().clone(),
            peer: Ed25519Signer::from_seed(&[2; 32]).key().clone(),
            conversation: "one".to_owned(),
        }
    }

    fn time(at: i64) -> UnixMillis {
        UnixMillis::new(at).unwrap()
    }

    fn wait(scope: &Scope, id: usize, target: usize, read: bool) -> Waiting {
        let target = format!("{target:032x}");
        let id = format!("{id:032x}");
        let content = serde_json::from_value(serde_json::json!({
            "v": 2, "kind": if read { "read" } else { "react" }, "nonce": id,
            "at": 1, "to": target, "key": "like", "on": true
        }))
        .unwrap();
        Waiting {
            scope: scope.clone(),
            id,
            target,
            content,
        }
    }

    #[tokio::test]
    async fn chat_waiting_caps_preserve_newer_entries_and_coalesce_reads() {
        let scope = scope();
        let store = MemorySocialStore::new(scope.sender.clone()).unwrap();
        let mut tx = store.begin().await.unwrap();
        for i in 0..=CHAT_WAITING_PER_TARGET {
            let evicted = keep_waiting(tx.as_mut(), &wait(&scope, i, 0, false), time(i as i64))
                .await
                .unwrap();
            assert_eq!(evicted, usize::from(i == CHAT_WAITING_PER_TARGET));
        }
        let (live, _, _) = load::<Waiting>(tx.as_mut(), WAITING, CHAT_WAITING_MS, time(32))
            .await
            .unwrap();
        assert_eq!(live.len(), 32);
        assert_eq!(live.first().unwrap().1.id, format!("{:032x}", 1));
        for i in 33..=257 {
            keep_waiting(tx.as_mut(), &wait(&scope, i, i, false), time(i as i64))
                .await
                .unwrap();
        }
        keep_waiting(tx.as_mut(), &wait(&scope, 259, 500, true), time(259))
            .await
            .unwrap();
        keep_waiting(tx.as_mut(), &wait(&scope, 258, 501, true), time(260))
            .await
            .unwrap();
        let (live, _, _) = load::<Waiting>(tx.as_mut(), WAITING, CHAT_WAITING_MS, time(260))
            .await
            .unwrap();
        assert_eq!(live.len(), 256);
        let reads: Vec<_> = live
            .iter()
            .filter(|(_, item)| matches!(item.content.kind, Kind::Read { .. }))
            .collect();
        assert_eq!(reads.len(), 1);
        assert_eq!(reads[0].1.target, format!("{:032x}", 500));
        tx.rollback().await;
    }

    #[tokio::test]
    async fn chat_waiting_total_is_bounded_across_conversations() {
        let mut scope = scope();
        let store = MemorySocialStore::new(scope.sender.clone()).unwrap();
        let mut tx = store.begin().await.unwrap();
        for i in 0..CHAT_WAITING_TOTAL {
            scope.conversation = (i / 16).to_string();
            save(
                tx.as_mut(),
                WAITING,
                i,
                &wait(&scope, i, i, false),
                None,
                time(i as i64),
            )
            .await
            .unwrap();
        }
        let item = wait(&scope, CHAT_WAITING_TOTAL, CHAT_WAITING_TOTAL, false);
        assert_eq!(
            keep_waiting(tx.as_mut(), &item, time(4096)).await.unwrap(),
            1
        );
        let rows = tx
            .list_opaque(WAITING, RecordLimits::DEFAULT)
            .await
            .unwrap();
        assert_eq!(rows.len(), 4096);
        assert!(rows.iter().all(|row| row.deleted_at.is_none()));
        let oldest: Waiting = serde_json::from_value(
            rows.iter()
                .find(|row| row.id.as_str() == "0000")
                .unwrap()
                .value
                .clone(),
        )
        .unwrap();
        assert_eq!(oldest.id, item.id);
        tx.rollback().await;
    }

    #[tokio::test]
    async fn chat_unknown_clamps_bytes_slots_and_expiration() {
        let scope = scope();
        let store = MemorySocialStore::new(scope.sender.clone()).unwrap();
        let mut tx = store.begin().await.unwrap();
        let mut item = Unknown {
            scope,
            id: String::new(),
            body: base64url_encode(&vec![b'x'; 32 * 1024]),
            bytes: 32 * 1024,
            version: "old".to_owned(),
        };
        for i in 0..=32 {
            item.id = i.to_string();
            let evicted = keep_unknown(tx.as_mut(), &item, time(i)).await.unwrap();
            assert_eq!(evicted, usize::from(i == 32));
        }
        let (live, _, _) = load::<Unknown>(tx.as_mut(), UNKNOWN, CHAT_UNKNOWN_MS, time(32))
            .await
            .unwrap();
        assert_eq!(live.len(), 32);
        assert_eq!(live[0].1.id, "1");
        let (live, _, expired) = load::<Unknown>(
            tx.as_mut(),
            UNKNOWN,
            CHAT_UNKNOWN_MS,
            time(CHAT_UNKNOWN_MS + 1),
        )
        .await
        .unwrap();
        assert_eq!((live.len(), expired), (31, 1));
        tx.rollback().await;

        let mut tx = store.begin().await.unwrap();
        item.body = base64url_encode(b"{}");
        item.bytes = 2;
        for i in 0..512 {
            item.id = i.to_string();
            save(tx.as_mut(), UNKNOWN, i, &item, None, time(i as i64))
                .await
                .unwrap();
        }
        item.id = "512".to_owned();
        assert_eq!(
            keep_unknown(tx.as_mut(), &item, time(512)).await.unwrap(),
            1
        );
        let (live, free, _) = load::<Unknown>(tx.as_mut(), UNKNOWN, CHAT_UNKNOWN_MS, time(512))
            .await
            .unwrap();
        assert_eq!(live[0].1.id, "1");
        assert_eq!((live.len(), free.len()), (512, 0));
        tx.rollback().await;
    }
}
