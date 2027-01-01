use std::collections::{BTreeSet, HashMap, HashSet};

use serde::Serialize;

use crate::{
    identity::PeerKey,
    peer::{admin::AdminResourceKind, Stream},
    protocol::{
        decode_with_registry, encode_with_registry, BrowseCapability, Capabilities, CoreMessage,
        RegisteredMessage,
    },
    sync::{
        labels,
        merge::SyncRecord,
        messages::{
            valid_hosted_app, valid_hosted_apps, SummaryItem, SyncItem, SyncMessage,
            SyncMessageBody, DEVICE_SYNC_FEATURE, DEVICE_SYNC_VERSION, LABEL_CLOCKS_VERSION,
            MAX_BYTES, MAX_HOSTED_APPS, MAX_HOSTED_APPS_BYTES, MAX_ITEMS, MAX_RECORDS,
            SYNC_MESSAGE_KINDS, SYNC_MESSAGE_KINDS_V10, SYNC_MESSAGE_KINDS_V11,
            SYNC_MESSAGE_KINDS_V2, SYNC_MESSAGE_KINDS_V4, SYNC_MESSAGE_KINDS_V5,
            SYNC_MESSAGE_KINDS_V6, SYNC_MESSAGE_KINDS_V7, SYNC_MESSAGE_KINDS_V8,
            SYNC_MESSAGE_KINDS_V9,
        },
        summary::diff_summary,
    },
};

use super::{records, Context, PeerError};

pub(super) const HOSTED_APPS_FEATURE: &str = "linked-hosted-apps";

pub(in crate::peer::core) fn version(capabilities: &Capabilities) -> Option<u32> {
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

#[derive(Default)]
pub(super) struct SyncReply {
    pub(super) hosted_apps: Option<Vec<String>>,
}

/// a page is bounded by both the kind's item cap and the shared sync frame limit.
fn pages<T: Serialize>(
    items: impl IntoIterator<Item = T>,
    max: usize,
    reserve: usize,
) -> Result<Vec<Vec<T>>, PeerError> {
    let mut pages = Vec::new();
    let mut batch = Vec::new();
    let mut bytes = 0;
    let max_bytes = MAX_BYTES - 1024 - reserve;
    for item in items {
        let cost = serde_json::to_vec(&item)?.len() + 1;
        if cost > max_bytes {
            return Err(PeerError::Invalid("sync item is too large"));
        }
        if batch.len() == max || bytes + cost > max_bytes {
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
            11.. => SYNC_MESSAGE_KINDS_V11,
            10 => SYNC_MESSAGE_KINDS_V10,
            9 => SYNC_MESSAGE_KINDS_V9,
            8 => SYNC_MESSAGE_KINDS_V8,
            7 => SYNC_MESSAGE_KINDS_V7,
            6 => SYNC_MESSAGE_KINDS_V6,
            5 => SYNC_MESSAGE_KINDS_V5,
            4 => SYNC_MESSAGE_KINDS_V4,
            2..=3 => SYNC_MESSAGE_KINDS_V2,
            _ => SYNC_MESSAGE_KINDS,
        }
    }

    async fn hello(&self, reply: bool, inventory: bool) -> Result<(), PeerError> {
        let node_id = self
            .ctx
            .options
            .signer
            .key()
            .canonical_text()
            .map_err(|_| PeerError::Invalid("invalid device key"))?;
        let mut capabilities = Capabilities::new(BrowseCapability::Knock)
            .with_feature(DEVICE_SYNC_FEATURE, DEVICE_SYNC_VERSION);
        if inventory {
            capabilities = capabilities.with_feature(HOSTED_APPS_FEATURE, 1);
        }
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
        self.ctx.require_sync_peer(self.peer).await?;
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

    async fn send_summary(
        &self,
        items: Vec<SummaryItem>,
        mut hosted_apps: Option<Vec<String>>,
    ) -> Result<(), PeerError> {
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
        let reserve = hosted_apps.as_ref().map_or(0, |_| MAX_HOSTED_APPS_BYTES);
        let pages = pages(items, MAX_ITEMS, reserve)?;
        let total = pages.len();
        for (page, items) in pages.into_iter().enumerate() {
            self.send(SyncMessageBody::Summary {
                identity: self.ctx.key().clone(),
                items,
                page: page as u64,
                more: Some(page + 1 < total),
                hosted_apps: hosted_apps.take(),
            })
            .await?;
        }
        Ok(())
    }

    async fn read_summary(
        &self,
        first: SyncMessageBody,
    ) -> Result<(Vec<SummaryItem>, Option<Vec<String>>), PeerError> {
        let SyncMessageBody::Ops { ops } = first else {
            return Err(PeerError::Invalid(
                "expected device operations before sync summary",
            ));
        };
        self.ctx.admit_sync_ops(self.peer, ops).await?;
        let mut summary = Vec::new();
        let mut seen = HashSet::new();
        let mut inventory = None;
        for page in 0.. {
            let SyncMessageBody::Summary {
                identity,
                items,
                page: next,
                more,
                hosted_apps,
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
            if page == 0 {
                inventory = hosted_apps;
            }
            summary.extend(items);
            if more != Some(true) {
                return Ok((summary, inventory));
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
        let pages = pages(records, MAX_RECORDS, 0)?;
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

    pub(super) async fn dial(
        mut self,
        push: Option<&SyncRecord>,
        inventory: bool,
    ) -> Result<Option<SyncReply>, PeerError> {
        self.hello(false, inventory).await?;
        let RegisteredMessage::Core(CoreMessage::HelloOk { capabilities, .. }) =
            self.read().await?
        else {
            return Ok(None);
        };
        let Some(version) = version(&capabilities) else {
            return Ok(None);
        };
        self.version = version;
        if let Some(row) = push {
            self.send_records(
                std::iter::once(row)
                    .filter(|row| records::item(row).is_ok_and(|item| item.kind.supports(version))),
            )
            .await?;
            return Ok(Some(SyncReply::default()));
        }
        let local = self.snapshot().await?;
        self.send_summary(local.items.clone(), None).await?;
        let (remote, hosted_apps) = self.read_summary(self.message().await?).await?;
        let (send, want) = diff_summary(&local.items, &remote);
        self.send_records(send.iter().filter_map(|item| local.rows.get(item)))
            .await?;
        for items in pages(want, MAX_ITEMS, 0)?
            .into_iter()
            .filter(|items| !items.is_empty())
        {
            self.send(SyncMessageBody::Want { items }).await?;
        }
        self.send(SyncMessageBody::Want { items: Vec::new() })
            .await?;
        self.read_records(self.message().await?).await?;
        let negotiated = inventory && capabilities.features.get(HOSTED_APPS_FEATURE) == Some(&1);
        Ok(Some(SyncReply {
            hosted_apps: if negotiated { hosted_apps } else { None },
        }))
    }

    pub(super) async fn answer(mut self, version: u32, inventory: bool) -> Result<(), PeerError> {
        self.version = version;
        self.hello(true, inventory).await?;
        let first = self.message().await?;
        if matches!(first, SyncMessageBody::Records { .. }) {
            return self.read_records(first).await;
        }
        let (remote, _) = self.read_summary(first).await?;
        let local = self.snapshot().await?;
        let (send, _) = diff_summary(&local.items, &remote);
        self.send_summary(
            local.items,
            if inventory { self.hosted_apps() } else { None },
        )
        .await?;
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

    fn hosted_apps(&self) -> Option<Vec<String>> {
        let mut apps = BTreeSet::new();
        if let Some(authority) = &self.ctx.options.admin_authority {
            for resource in authority.resources() {
                if resource.kind == AdminResourceKind::App && valid_hosted_app(&resource.id) {
                    apps.insert(&resource.id);
                    if apps.len() > MAX_HOSTED_APPS {
                        return None;
                    }
                }
            }
        }
        let apps: Vec<_> = apps.into_iter().cloned().collect();
        valid_hosted_apps(&apps).then_some(apps)
    }
}
