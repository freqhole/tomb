//! social policy wire serialization and defaults.

use super::*;

impl Serialize for SocialPolicy {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct Wire<'a> {
            #[serde(flatten)]
            envelope: &'a Envelope,
            ext: Value,
            extra: Value,
            request_mode: RequestMode,
            accept: &'a AcceptSettings,
            profile: &'a ProfilePolicy,
            profile_rules: ProfileRules,
            relay: &'a RelayPolicy,
            limits: &'a AbuseLimits,
            blocked: BlockedHandling,
            tombstones: &'a TombstonePolicy,
            knock: &'a KnockSettings,
            apps: &'a AuthorizationPolicy,
            app_bounds: &'a PolicyBounds,
        }
        self.validate().map_err(serde::ser::Error::custom)?;
        let ext = checked_bag(&self.ext, "ext").map_err(serde::ser::Error::custom)?;
        let extra = checked_bag(&self.extra, "extra").map_err(serde::ser::Error::custom)?;
        let unknown = checked_bag(&self.unknown_fields, "unknown fields")
            .map_err(serde::ser::Error::custom)?;
        let mut fields = match unknown {
            Value::Object(fields) => fields,
            _ => {
                return Err(serde::ser::Error::custom(
                    "unknown fields must be an object",
                ));
            }
        };
        let known = serde_json::to_value(Wire {
            envelope: &self.envelope,
            ext,
            extra,
            request_mode: self.request_mode,
            accept: &self.accept,
            profile: &self.profile,
            profile_rules: self.profile_rules,
            relay: &self.relay,
            limits: &self.limits,
            blocked: self.blocked,
            tombstones: &self.tombstones,
            knock: &self.knock,
            apps: &self.apps,
            app_bounds: &self.app_bounds,
        })
        .map_err(serde::ser::Error::custom)?;
        let known = known.as_object().ok_or_else(|| {
            serde::ser::Error::custom("social policy must serialize as an object")
        })?;
        fields.extend(known.clone());
        Value::Object(fields).serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for SocialPolicy {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct RawSocialPolicy {
            #[serde(flatten)]
            envelope: Envelope,
            #[serde(default)]
            ext: Ext,
            #[serde(default)]
            extra: Extra,
            #[serde(default = "default_request_mode")]
            request_mode: RequestMode,
            #[serde(default)]
            accept: AcceptSettings,
            #[serde(default = "default_profile_policy")]
            profile: ProfilePolicy,
            #[serde(default)]
            profile_rules: ProfileRules,
            #[serde(default)]
            relay: RelayPolicy,
            #[serde(default)]
            limits: AbuseLimits,
            #[serde(default)]
            blocked: BlockedHandling,
            #[serde(default)]
            tombstones: TombstonePolicy,
            #[serde(default)]
            knock: KnockSettings,
            #[serde(default)]
            apps: AuthorizationPolicy,
            #[serde(default = "default_policy_bounds")]
            app_bounds: PolicyBounds,
            #[serde(flatten, default)]
            unknown_fields: Extra,
        }

        let mut value = Value::deserialize(deserializer)?;
        let object = value
            .as_object_mut()
            .ok_or_else(|| de::Error::custom("social policy must be a JSON object"))?;
        let defaults = serde_json::to_value(default_envelope_value())
            .map_err(de::Error::custom)?
            .as_object()
            .cloned()
            .ok_or_else(|| de::Error::custom("invalid built-in policy envelope"))?;
        for (key, default) in defaults {
            object.entry(key).or_insert(default);
        }
        let raw: RawSocialPolicy = serde_json::from_value(value).map_err(de::Error::custom)?;
        if raw.ext.was_dropped() {
            return Err(de::Error::custom(
                "ext must be an object within the size and depth limits",
            ));
        }
        if raw.extra.was_dropped() {
            return Err(de::Error::custom(
                "extra must be an object within the size and depth limits",
            ));
        }
        Ok(Self {
            envelope: raw.envelope,
            ext: raw.ext,
            extra: raw.extra,
            request_mode: raw.request_mode,
            accept: raw.accept,
            profile: raw.profile,
            profile_rules: raw.profile_rules,
            relay: raw.relay,
            limits: raw.limits,
            blocked: raw.blocked,
            tombstones: raw.tombstones,
            knock: raw.knock,
            apps: raw.apps,
            app_bounds: raw.app_bounds,
            unknown_fields: raw.unknown_fields,
        })
    }
}
