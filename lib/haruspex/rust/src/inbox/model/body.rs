//! the inbox record body: offers, open links, the item body and its delivery
//! message.

use serde::{Deserialize, Serialize};

use crate::acl::Role;
use crate::identity::PeerKey;
use crate::record::{Enveloped, Ext, Extra, RecordBody, RecordLimits};

use super::{InboxAction, InboxState, InboxSummary, NO_EXPIRY_AT};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[non_exhaustive]
pub enum InboxOffer {
    Resource {
        resource: String,
        role: Role,
        #[serde(default, flatten)]
        unknown_fields: Extra,
    },
    Group {
        group: String,
        #[serde(default, flatten)]
        unknown_fields: Extra,
    },
}

impl InboxOffer {
    pub fn resource(resource: impl Into<String>, role: Role) -> Self {
        Self::Resource {
            resource: resource.into(),
            role,
            unknown_fields: Extra::new(),
        }
    }

    pub fn group(group: impl Into<String>) -> Self {
        Self::Group {
            group: group.into(),
            unknown_fields: Extra::new(),
        }
    }

    fn unknown_fields(&self) -> &Extra {
        match self {
            Self::Resource { unknown_fields, .. } | Self::Group { unknown_fields, .. } => {
                unknown_fields
            }
        }
    }

    fn unknown_fields_mut(&mut self) -> &mut Extra {
        match self {
            Self::Resource { unknown_fields, .. } | Self::Group { unknown_fields, .. } => {
                unknown_fields
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "target", rename_all = "snake_case")]
#[non_exhaustive]
pub enum OpenLink {
    App {
        url: String,
        #[serde(default, flatten)]
        unknown_fields: Extra,
    },
    Web {
        url: String,
        #[serde(default, flatten)]
        unknown_fields: Extra,
    },
}

impl OpenLink {
    pub fn app(url: impl Into<String>) -> Self {
        Self::App {
            url: url.into(),
            unknown_fields: Extra::new(),
        }
    }

    pub fn web(url: impl Into<String>) -> Self {
        Self::Web {
            url: url.into(),
            unknown_fields: Extra::new(),
        }
    }

    fn unknown_fields(&self) -> &Extra {
        match self {
            Self::App { unknown_fields, .. } | Self::Web { unknown_fields, .. } => unknown_fields,
        }
    }

    fn unknown_fields_mut(&mut self) -> &mut Extra {
        match self {
            Self::App { unknown_fields, .. } | Self::Web { unknown_fields, .. } => unknown_fields,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub struct InboxItemBody {
    pub kind: String,
    pub app: String,
    pub from: PeerKey,
    pub to: Vec<PeerKey>,
    pub summary: InboxSummary,
    pub offer: Option<InboxOffer>,
    pub open: Vec<OpenLink>,
    pub actions: Vec<InboxAction>,
    pub state: InboxState,
    pub expires_at: i64,
    #[serde(default, flatten)]
    unknown_fields: Extra,
}

pub type InboxItem = Enveloped<InboxItemBody>;

impl InboxItemBody {
    pub fn from_delivery(message: &InboxItemDelivery) -> Self {
        Self {
            kind: message.kind.clone(),
            app: message.app.clone(),
            from: message.from.clone(),
            to: message.to.clone(),
            summary: message.summary.clone(),
            offer: message.offer.clone(),
            open: message.open.clone(),
            actions: message.actions.clone(),
            state: InboxState::New,
            expires_at: message.expires_at,
            unknown_fields: Extra::new(),
        }
    }
}

impl RecordBody for InboxItemBody {
    const KIND: &'static str = "inbox_item";
    const V: u32 = 1;

    fn validate(&self) -> Result<(), String> {
        self.validate_with_limits(RecordLimits::default())
    }

    fn validate_with_limits(&self, limits: RecordLimits) -> Result<(), String> {
        if self.kind.is_empty() || self.app.is_empty() {
            return Err("inbox kind and app must not be empty".into());
        }
        self.from
            .canonical_text()
            .map_err(|_| "invalid sender key")?;
        for peer in &self.to {
            peer.canonical_text().map_err(|_| "invalid recipient key")?;
        }
        if !(0..=NO_EXPIRY_AT).contains(&self.expires_at) {
            return Err("expiry must be a nonnegative safe integer".into());
        }
        if !self.unknown_fields.is_valid_with_limits(limits) {
            return Err("unknown inbox fields exceed record limits".into());
        }
        if !self.summary.unknown_fields.is_valid_with_limits(limits)
            || self
                .offer
                .as_ref()
                .is_some_and(|offer| !offer.unknown_fields().is_valid_with_limits(limits))
            || self
                .open
                .iter()
                .any(|link| !link.unknown_fields().is_valid_with_limits(limits))
        {
            return Err("unknown nested inbox fields exceed record limits".into());
        }
        Ok(())
    }

    fn from_value_with_limits(
        value: serde_json::Value,
        limits: RecordLimits,
    ) -> Result<Self, String> {
        let mut fields = value
            .as_object()
            .cloned()
            .ok_or_else(|| "inbox body must be an object".to_owned())?;
        let known = [
            "kind",
            "app",
            "from",
            "to",
            "summary",
            "offer",
            "open",
            "actions",
            "state",
            "expires_at",
        ];
        let unknown = fields
            .iter()
            .filter(|(key, _)| !known.contains(&key.as_str()))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        fields.retain(|key, _| known.contains(&key.as_str()));
        let mut body: Self = serde_json::from_value(serde_json::Value::Object(fields))
            .map_err(|error| error.to_string())?;
        body.unknown_fields =
            Extra::from_value_with_limits(serde_json::Value::Object(unknown), limits);
        body.summary.unknown_fields = nested_unknown(
            value.get("summary"),
            &["title", "subtitle", "thumbnail", "message"],
            limits,
        );
        if let Some(offer) = &mut body.offer {
            let known: &[&str] = match offer {
                InboxOffer::Resource { .. } => &["kind", "resource", "role"],
                InboxOffer::Group { .. } => &["kind", "group"],
            };
            *offer.unknown_fields_mut() = nested_unknown(value.get("offer"), known, limits);
        }
        if let Some(raw_links) = value.get("open").and_then(serde_json::Value::as_array) {
            for (link, raw) in body.open.iter_mut().zip(raw_links) {
                *link.unknown_fields_mut() = nested_unknown(Some(raw), &["target", "url"], limits);
            }
        }
        Ok(body)
    }

    fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }

    fn index(&self) -> Vec<(String, String)> {
        vec![("app".to_owned(), self.app.clone())]
    }
}

fn nested_unknown(
    value: Option<&serde_json::Value>,
    known: &[&str],
    limits: RecordLimits,
) -> Extra {
    let fields = value
        .and_then(serde_json::Value::as_object)
        .map(|object| {
            object
                .iter()
                .filter(|(key, _)| !known.contains(&key.as_str()))
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect()
        })
        .unwrap_or_default();
    Extra::from_value_with_limits(serde_json::Value::Object(fields), limits)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct InboxItemDelivery {
    pub source_item_id: String,
    pub kind: String,
    pub app: String,
    pub from: PeerKey,
    pub to: Vec<PeerKey>,
    pub summary: InboxSummary,
    pub offer: Option<InboxOffer>,
    pub open: Vec<OpenLink>,
    pub actions: Vec<InboxAction>,
    pub expires_at: i64,
    pub ext: Ext,
    pub extra: Extra,
}
