//! portable, private address-book entries.

use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

use crate::identity::PeerKey;
use crate::record::{Envelope, Ext, Extra};

use super::super::{UnixMillis, MAX_UNIX_MILLIS};

#[derive(Debug, Clone, PartialEq)]
pub struct Contact {
    pub envelope: Envelope,
    pub peer_key: PeerKey,
    pub nickname: Option<String>,
    pub note: Option<String>,
    pub ext: Ext,
    pub extra: Extra,
    unknown_fields: Extra,
}

impl Serialize for Contact {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.validate().map_err(serde::ser::Error::custom)?;
        let mut map = serde_json::to_value(&self.unknown_fields)
            .map_err(serde::ser::Error::custom)?
            .as_object()
            .cloned()
            .ok_or_else(|| serde::ser::Error::custom("unknown fields must be an object"))?;
        if let Value::Object(envelope) =
            serde_json::to_value(&self.envelope).map_err(serde::ser::Error::custom)?
        {
            map.extend(envelope);
        }
        map.insert(
            "peer_key".into(),
            serde_json::to_value(&self.peer_key).map_err(serde::ser::Error::custom)?,
        );
        map.insert(
            "nickname".into(),
            serde_json::to_value(&self.nickname).map_err(serde::ser::Error::custom)?,
        );
        map.insert(
            "note".into(),
            serde_json::to_value(&self.note).map_err(serde::ser::Error::custom)?,
        );
        map.insert(
            "ext".into(),
            serde_json::to_value(&self.ext).map_err(serde::ser::Error::custom)?,
        );
        map.insert(
            "extra".into(),
            serde_json::to_value(&self.extra).map_err(serde::ser::Error::custom)?,
        );
        Value::Object(map).serialize(serializer)
    }
}

#[derive(Deserialize)]
struct ContactWire {
    #[serde(flatten)]
    envelope: Envelope,
    peer_key: PeerKey,
    #[serde(default)]
    nickname: Option<String>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    ext: Ext,
    #[serde(default)]
    extra: Extra,
    #[serde(flatten)]
    unknown_fields: Extra,
}

impl TryFrom<ContactWire> for Contact {
    type Error = &'static str;

    fn try_from(wire: ContactWire) -> Result<Self, Self::Error> {
        let contact = Self {
            envelope: wire.envelope,
            peer_key: wire.peer_key,
            nickname: wire.nickname,
            note: wire.note,
            ext: wire.ext,
            extra: wire.extra,
            unknown_fields: wire.unknown_fields,
        };
        contact.validate()?;
        Ok(contact)
    }
}

impl<'de> Deserialize<'de> for Contact {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        ContactWire::deserialize(deserializer)?
            .try_into()
            .map_err(de::Error::custom)
    }
}

impl Contact {
    pub fn new(
        envelope: Envelope,
        peer_key: PeerKey,
        nickname: Option<String>,
        note: Option<String>,
    ) -> Result<Self, &'static str> {
        let contact = Self {
            envelope,
            peer_key,
            nickname,
            note,
            ext: Ext::new(),
            extra: Extra::new(),
            unknown_fields: Extra::new(),
        };
        contact.validate()?;
        Ok(contact)
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        if self.envelope.id.is_empty() {
            return Err("record id must not be empty");
        }
        if self.envelope.v == 0 {
            return Err("record version must be at least one");
        }
        if self.envelope.rev > MAX_UNIX_MILLIS as u64 {
            return Err("record revision must be a nonnegative safe integer");
        }
        UnixMillis::new(self.envelope.updated_at)?;
        if let Some(deleted_at) = self.envelope.deleted_at {
            UnixMillis::new(deleted_at)?;
        }
        self.peer_key
            .canonical_text()
            .map_err(|_| "invalid peer key")?;
        validate_bags(&self.ext, &self.extra, &self.unknown_fields)?;
        Ok(())
    }

    pub fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }

    pub fn unknown_fields_mut(&mut self) -> &mut Extra {
        &mut self.unknown_fields
    }
}

fn validate_bags(ext: &Ext, extra: &Extra, unknown_fields: &Extra) -> Result<(), &'static str> {
    if ext.was_dropped() || extra.was_dropped() || unknown_fields.was_dropped() {
        return Err("record data was dropped because it exceeded size or depth limits");
    }
    validate_bag(ext)?;
    validate_bag(extra)
}

fn validate_bag<T: Serialize>(bag: &T) -> Result<(), &'static str> {
    let value = serde_json::to_value(bag).map_err(|_| "invalid record data")?;
    let encoded = serde_json::to_vec(&value).map_err(|_| "invalid record data")?;
    if encoded.len() > crate::record::MAX_EXTRA_BYTES
        || value_depth(&value) > crate::record::MAX_EXTRA_DEPTH
    {
        return Err("record data exceeds size or depth limit");
    }
    Ok(())
}

fn value_depth(value: &Value) -> usize {
    match value {
        Value::Array(values) => 1 + values.iter().map(value_depth).max().unwrap_or_default(),
        Value::Object(values) => 1 + values.values().map(value_depth).max().unwrap_or_default(),
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn peer() -> PeerKey {
        PeerKey::parse(&format!("ed25519-v1:{}", "ab".repeat(32))).unwrap()
    }

    #[test]
    fn contact_is_a_flat_portable_record_and_round_trips() {
        let mut contact = Contact::new(
            Envelope::new("contact-1", 42).unwrap(),
            peer(),
            Some("my nickname".into()),
            Some("private note".into()),
        )
        .unwrap();
        contact.ext.set("app", json!({"kept": true}));
        contact.extra.insert("future", json!("kept"));
        let value = serde_json::to_value(&contact).unwrap();
        assert_eq!(value["id"], "contact-1");
        assert_eq!(value["updated_at"], 42);
        assert_eq!(value["peer_key"], peer().canonical_text().unwrap());
        assert_eq!(value["nickname"], "my nickname");
        assert_eq!(value["note"], "private note");
        assert_eq!(value["ext"]["app"]["kept"], true);
        assert_eq!(value["extra"]["future"], "kept");
        assert_eq!(serde_json::from_value::<Contact>(value).unwrap(), contact);
    }

    #[test]
    fn unknown_top_level_fields_survive_decode_edit_encode() {
        let mut value = serde_json::to_value(
            Contact::new(Envelope::new("contact-1", 42).unwrap(), peer(), None, None).unwrap(),
        )
        .unwrap();
        value["future_contact_field"] = json!({"value": "keep"});
        let mut contact: Contact = serde_json::from_value(value).unwrap();
        assert_eq!(
            contact.unknown_fields().get("future_contact_field"),
            Some(&json!({"value": "keep"}))
        );
        contact.nickname = Some("edited nickname".into());
        let encoded = serde_json::to_value(contact).unwrap();
        assert_eq!(encoded["future_contact_field"], json!({"value": "keep"}));
        assert_eq!(encoded["nickname"], "edited nickname");
        assert!(encoded.get("unknown_fields").is_none());
    }

    #[test]
    fn contact_deserialization_rejects_invalid_record_identity_and_time() {
        let valid = json!({
            "id": "contact-1",
            "rev": 0,
            "updated_at": 0,
            "deleted_at": null,
            "v": 1,
            "peer_key": peer().canonical_text().unwrap(),
            "nickname": null,
            "note": null,
            "ext": {},
            "extra": {}
        });
        for (field, invalid) in [
            ("id", json!("")),
            ("updated_at", json!(-1)),
            ("rev", json!(MAX_UNIX_MILLIS as u64 + 1)),
            ("v", json!(0)),
            ("peer_key", json!("not-a-peer-key")),
        ] {
            let mut value = valid.clone();
            value[field] = invalid;
            assert!(serde_json::from_value::<Contact>(value).is_err(), "{field}");
        }

        for field in ["ext", "extra"] {
            let mut value = valid.clone();
            value[field] = json!({"oversized": "x".repeat(crate::record::MAX_EXTRA_BYTES)});
            assert!(
                serde_json::from_value::<Contact>(value).is_err(),
                "dropped {field} was accepted"
            );
        }
        let mut oversized_unknown = valid;
        oversized_unknown["unknown"] = json!("x".repeat(crate::record::MAX_EXTRA_BYTES));
        assert!(serde_json::from_value::<Contact>(oversized_unknown).is_err());
    }

    #[test]
    fn contact_serialization_rechecks_mutated_fields_and_bag_bounds() {
        let mut contact =
            Contact::new(Envelope::new("contact-1", 0).unwrap(), peer(), None, None).unwrap();
        contact.envelope.updated_at = -1;
        assert!(serde_json::to_value(&contact).is_err());
        contact.envelope.updated_at = 0;
        contact.ext.set(
            "oversized",
            json!("x".repeat(crate::record::MAX_EXTRA_BYTES)),
        );
        assert!(serde_json::to_value(&contact).is_err());

        contact.ext = serde_json::from_value(json!({
            "oversized": "x".repeat(crate::record::MAX_EXTRA_BYTES)
        }))
        .unwrap();
        assert!(contact.ext.was_dropped());
        assert!(contact.validate().is_err());
        assert!(serde_json::to_value(&contact).is_err());

        contact.ext = Ext::new();
        contact.extra = serde_json::from_value(json!({
            "oversized": "x".repeat(crate::record::MAX_EXTRA_BYTES)
        }))
        .unwrap();
        assert!(contact.extra.was_dropped());
        assert!(contact.validate().is_err());
        assert!(serde_json::to_value(&contact).is_err());
    }
}
