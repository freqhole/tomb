//! preparatory namespaced relay routing, not connected to a relay transport.
//! payload validation and policy belong to callers.

use super::features::{Agreed, INBOX_FEATURE, INBOX_VERSION};

pub const INBOX_NAMESPACE: &str = "haruspex";
pub const INBOX_ITEM_KIND: &str = "haruspex:inbox-item";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub struct RelayKindEntry {
    pub namespace: &'static str,
    pub kind: &'static str,
    pub feature: &'static str,
    pub version: u32,
}

pub static RELAY_KINDS: &[RelayKindEntry] = &[RelayKindEntry {
    namespace: INBOX_NAMESPACE,
    kind: INBOX_ITEM_KIND,
    feature: INBOX_FEATURE,
    version: INBOX_VERSION,
}];

#[derive(Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum RelayDispatch<'a, T> {
    Handled(T),
    Opaque(&'a [u8]),
}

/// dispatch only negotiated registered payloads; leave every other payload opaque.
///
/// the caller must enforce relay policy, deadline, byte bounds and sender/target
/// authorization. the handler must validate its own payload before delivery.
/// handler errors propagate and never become opaque forwarding.
pub fn dispatch_relay_payload<'a, T, E>(
    namespace: Option<&str>,
    kind: &str,
    payload: &'a [u8],
    agreed: &Agreed,
    handler: impl FnOnce(&RelayKindEntry, &[u8]) -> Result<T, E>,
) -> Result<RelayDispatch<'a, T>, E> {
    let entry = RELAY_KINDS.iter().find(|entry| {
        namespace == Some(entry.namespace)
            && kind == entry.kind
            && agreed.supports(entry.feature) == Some(entry.version)
    });
    match entry {
        Some(entry) => handler(entry, payload).map(RelayDispatch::Handled),
        None => Ok(RelayDispatch::Opaque(payload)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::features::{negotiate, Features};

    fn agreed(version: u32) -> Agreed {
        let features = Features::from([(INBOX_FEATURE.to_owned(), version)]);
        negotiate(Some(&features), Some(&features))
    }

    #[test]
    fn inbox_requires_exact_namespace_kind_and_negotiated_version() {
        let bytes = b"{\"future\":{\"v\":2}}";
        let inbox = agreed(1);
        assert_eq!(
            dispatch_relay_payload(
                Some(INBOX_NAMESPACE),
                INBOX_ITEM_KIND,
                bytes,
                &inbox,
                |entry, payload| Ok::<_, ()>((entry.kind, payload.len())),
            )
            .unwrap(),
            RelayDispatch::Handled((INBOX_ITEM_KIND, bytes.len()))
        );
        for (namespace, kind, agreed) in [
            (None, INBOX_ITEM_KIND, inbox.clone()),
            (Some("other"), INBOX_ITEM_KIND, inbox.clone()),
            (Some(INBOX_NAMESPACE), "haruspex:future", inbox),
            (Some(INBOX_NAMESPACE), INBOX_ITEM_KIND, Agreed::none()),
            (Some(INBOX_NAMESPACE), INBOX_ITEM_KIND, agreed(2)),
        ] {
            let result =
                dispatch_relay_payload(namespace, kind, bytes, &agreed, |_, _| -> Result<(), ()> {
                    panic!("unnegotiated or unknown relay reached handler")
                })
                .unwrap();
            assert_eq!(result, RelayDispatch::Opaque(bytes.as_slice()));
        }
    }

    #[test]
    fn handler_validation_failure_never_falls_back_to_forwarding() {
        let result = dispatch_relay_payload(
            Some(INBOX_NAMESPACE),
            INBOX_ITEM_KIND,
            b"invalid",
            &agreed(1),
            |_, _| Err::<(), _>("invalid inbox payload"),
        );
        assert_eq!(result, Err("invalid inbox payload"));
    }
}
