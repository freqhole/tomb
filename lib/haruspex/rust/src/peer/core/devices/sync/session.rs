use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::{
    identity::PeerKey,
    peer::Stream,
    protocol::{
        decode_with_registry, encode_with_registry, BrowseCapability, Capabilities, CoreMessage,
        RegisteredMessage,
    },
    sync::{
        labels,
        merge::SyncRecord,
        messages::{
            SummaryItem, SyncItem, SyncMessage, SyncMessageBody, DEVICE_SYNC_FEATURE,
            DEVICE_SYNC_VERSION, LABEL_CLOCKS_VERSION, MAX_BYTES, MAX_ITEMS, MAX_RECORDS,
            SYNC_MESSAGE_KINDS, SYNC_MESSAGE_KINDS_V2, SYNC_MESSAGE_KINDS_V4,
            SYNC_MESSAGE_KINDS_V5, SYNC_MESSAGE_KINDS_V6,
        },
        summary::diff_summary,
    },
};

use super::{records, Context, PeerError};

pub(super) fn version(capabilities: &Capabilities) -> Option<u32> {
    capabilities
        .features
        .get(DEVICE_SYNC_FEATURE)
        .copied()
        .filter(|&version| version > 0)
        .map(|version| version.min(DEVICE_SYNC_VERSION))
}

pub(super) struct Session<'a> {
    ctx: &'a Context,
    peer: &'a PeerKey,
    stream: &'a dyn Stream,
    version: u32,
}

struct Summary {
    items: Vec<SummaryItem>,
    rows: HashMap<SyncItem, SyncRecord>,
}

/// a page is bounded by both the kind's item cap and the shared sync frame limit.
fn pages<T: Serialize>(
    items: impl IntoIterator<Item = T>,
    max: usize,
) -> Result<Vec<Vec<T>>, PeerError> {
    let mut pages = Vec::new();
    let mut batch = Vec::new();
    let mut bytes = 0;
    for item in items {
        let cost = serde_json::to_vec(&item)?.len() + 1;
        if cost > MAX_BYTES - 1024 {
            return Err(PeerError::Invalid("sync item is too large"));
        }
        if batch.len() == max || bytes + cost > MAX_BYTES - 1024 {
            pages.push(std::mem::take(&mut batch));
            bytes = 0;
        }
        bytes += cost;
        batch.push(item);
    }
    if !batch.is_empty() || pages.is_empty() {
        pages.push(batch);
    }
    Ok(pages)
}

impl<'a> Session<'a> {
    pub(super) fn new(ctx: &'a Context, peer: &'a PeerKey, stream: &'a dyn Stream) -> Self {
        Self {
            ctx,
            peer,
            stream,
            version: 1,
        }
    }

    fn registry(&self) -> &'static [crate::protocol::KindEntry<SyncMessage>] {
        match self.version {
            6.. => SYNC_MESSAGE_KINDS_V6,
            5 => SYNC_MESSAGE_KINDS_V5,
            4 => SYNC_MESSAGE_KINDS_V4,
            2..=3 => SYNC_MESSAGE_KINDS_V2,
            _ => SYNC_MESSAGE_KINDS,
        }
    }

    async fn hello(&self, reply: bool) -> Result<(), PeerError> {
        let node_id = self
            .ctx
            .options
            .signer
            .key()
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid device key"))?;
        let capabilities = Capabilities::new(BrowseCapability::Knock)
            .with_feature(DEVICE_SYNC_FEATURE, DEVICE_SYNC_VERSION);
        let message = if reply {
            CoreMessage::HelloOk {
                v: 1,
                node_id,
                username: None,
                avatar_blob_id: None,
                capabilities,
            }
        } else {
            CoreMessage::Hello {
                v: 1,
                node_id,
                username: None,
                avatar_blob_id: None,
                capabilities,
            }
        };
        self.ctx.require_sync_peer(self.peer).await?;
        self.stream.send(serde_json::to_vec(&message)?).await?;
        Ok(())
    }

    async fn send(&self, body: SyncMessageBody) -> Result<(), PeerError> {
        self.ctx.require_sync_peer(self.peer).await?;
        let frame = encode_with_registry(
            &RegisteredMessage::Registered(SyncMessage { v: 1, body }),
            self.registry(),
        )?;
        let bytes = serde_json::to_vec(&frame)?;
        if bytes.len() > MAX_BYTES {
            return Err(PeerError::Invalid("sync frame is too large"));
        }
        self.stream.send(bytes).await?;
        Ok(())
    }

    async fn read(&self) -> Result<RegisteredMessage<SyncMessage>, PeerError> {
        let frame = self
            .stream
            .next_frame()
            .await?
            .ok_or(PeerError::Invalid("device sync stream closed early"))?;
        if frame.len() > MAX_BYTES {
            return Err(PeerError::Invalid("sync frame is too large"));
        }
        self.ctx.require_sync_peer(self.peer).await?;
        Ok(decode_with_registry(
            serde_json::from_slice(&frame)?,
            self.registry(),
        )?)
    }

    async fn message(&self) -> Result<SyncMessageBody, PeerError> {
        match self.read().await? {
            RegisteredMessage::Registered(message) => Ok(message.body),
            _ => Err(PeerError::Invalid("expected a device sync message")),
        }
    }

    async fn snapshot(&self) -> Result<Summary, PeerError> {
        let mut items = Vec::new();
        let mut rows = HashMap::new();
        for row in self.ctx.sync_list(self.version).await? {
            let item = records::item(&row)?;
            items.push(SummaryItem {
                item: item.clone(),
                hlc: row.record.envelope.hlc.clone(),
            });
            rows.insert(item, row);
        }
        Ok(Summary { items, rows })
    }

    async fn send_summary(&self, items: Vec<SummaryItem>) -> Result<(), PeerError> {
        let options = self
            .ctx
            .options
            .devices
            .as_ref()
            .expect("sync requires devices");
        self.send(SyncMessageBody::Ops {
            ops: options.ops.list(self.ctx.key()).await?,
        })
        .await?;
        let pages = pages(items, MAX_ITEMS)?;
        let total = pages.len();
        for (page, items) in pages.into_iter().enumerate() {
            self.send(SyncMessageBody::Summary {
                identity: self.ctx.key().clone(),
                items,
                page: page as u64,
                more: Some(page + 1 < total),
            })
            .await?;
        }
        Ok(())
    }

    async fn read_summary(&self, first: SyncMessageBody) -> Result<Vec<SummaryItem>, PeerError> {
        let SyncMessageBody::Ops { ops } = first else {
            return Err(PeerError::Invalid(
                "expected device operations before sync summary",
            ));
        };
        self.ctx.admit_sync_ops(self.peer, ops).await?;
        let mut summary = Vec::new();
        let mut seen = HashSet::new();
        for page in 0.. {
            let SyncMessageBody::Summary {
                identity,
                items,
                page: next,
                more,
            } = self.message().await?
            else {
                return Err(PeerError::Invalid("expected a sync summary page"));
            };
            if identity != *self.ctx.key()
                || next != page
                || (more == Some(true) && items.is_empty())
                || items.iter().any(|row| !seen.insert(row.item.clone()))
            {
                return Err(PeerError::Invalid("invalid sync summary page"));
            }
            summary.extend(items);
            if more != Some(true) {
                return Ok(summary);
            }
        }
        unreachable!("summary page index is bounded by the message codec")
    }

    async fn send_records<'r>(
        &self,
        records: impl IntoIterator<Item = &'r SyncRecord>,
    ) -> Result<(), PeerError> {
        let records = records
            .into_iter()
            .map(|row| {
                let mut value = records::wire(row)?;
                if self.version < LABEL_CLOCKS_VERSION && row.kind == "friend_edge" {
                    if let Some(body) = value["record"].as_object_mut() {
                        for field in labels::CLOCK_FIELDS {
                            body.remove(field);
                        }
                    }
                }
                Ok(value)
            })
            .collect::<Result<Vec<_>, PeerError>>()?;
        let pages = pages(records, MAX_RECORDS)?;
        let total = pages.len();
        for (index, records) in pages.into_iter().enumerate() {
            self.send(SyncMessageBody::Records {
                records,
                more: Some(index + 1 < total),
            })
            .await?;
            let SyncMessageBody::Skew { items } = self.message().await? else {
                return Err(PeerError::Invalid("expected sync batch acknowledgement"));
            };
            self.ctx.sync_skew(self.peer, items, true);
        }
        Ok(())
    }

    async fn read_records(&self, mut next: SyncMessageBody) -> Result<(), PeerError> {
        loop {
            let SyncMessageBody::Records { records, more } = next else {
                return Err(PeerError::Invalid("expected sync records"));
            };
            let skew = self
                .ctx
                .apply_sync(self.peer, records, self.version)
                .await?;
            self.ctx.sync_skew(self.peer, skew.clone(), false);
            self.send(SyncMessageBody::Skew { items: skew }).await?;
            if more != Some(true) {
                return Ok(());
            }
            next = self.message().await?;
        }
    }

    pub(super) async fn dial(mut self, push: Option<&SyncRecord>) -> Result<bool, PeerError> {
        self.hello(false).await?;
        let RegisteredMessage::Core(CoreMessage::HelloOk { capabilities, .. }) =
            self.read().await?
        else {
            return Ok(false);
        };
        let Some(version) = version(&capabilities) else {
            return Ok(false);
        };
        self.version = version;
        if let Some(row) = push {
            self.send_records(
                std::iter::once(row)
                    .filter(|row| records::item(row).is_ok_and(|item| item.kind.supports(version))),
            )
            .await?;
            return Ok(true);
        }
        let local = self.snapshot().await?;
        self.send_summary(local.items.clone()).await?;
        let remote = self.read_summary(self.message().await?).await?;
        let (send, want) = diff_summary(&local.items, &remote);
        self.send_records(send.iter().filter_map(|item| local.rows.get(item)))
            .await?;
        for items in pages(want, MAX_ITEMS)?
            .into_iter()
            .filter(|items| !items.is_empty())
        {
            self.send(SyncMessageBody::Want { items }).await?;
        }
        self.send(SyncMessageBody::Want { items: Vec::new() })
            .await?;
        self.read_records(self.message().await?).await?;
        Ok(true)
    }

    pub(super) async fn answer(mut self, version: u32) -> Result<(), PeerError> {
        self.version = version;
        self.hello(true).await?;
        let first = self.message().await?;
        if matches!(first, SyncMessageBody::Records { .. }) {
            return self.read_records(first).await;
        }
        let remote = self.read_summary(first).await?;
        let local = self.snapshot().await?;
        let (send, _) = diff_summary(&local.items, &remote);
        self.send_summary(local.items).await?;
        self.read_records(self.message().await?).await?;
        let mut available: HashSet<_> = send.into_iter().collect();
        let offered = available.clone();
        let mut wanted = Vec::new();
        loop {
            let SyncMessageBody::Want { items } = self.message().await? else {
                return Err(PeerError::Invalid("expected sync want"));
            };
            if items.is_empty() {
                break;
            }
            wanted.extend(items.into_iter().filter(|item| available.remove(item)));
        }
        let mut rows: Vec<_> = wanted
            .iter()
            .filter_map(|item| local.rows.get(item).cloned())
            .collect();
        if self.version >= LABEL_CLOCKS_VERSION {
            // a merge of the dialer's records may have restamped rows it already holds older copies
            // of; those go back too, so both sides end on the merged labels.
            let fresh = self.snapshot().await?;
            let (changed, _) = diff_summary(&fresh.items, &remote);
            rows.extend(
                changed
                    .iter()
                    .filter(|item| !offered.contains(*item))
                    .filter_map(|item| fresh.rows.get(item).cloned()),
            );
        }
        self.send_records(&rows).await
    }
}
