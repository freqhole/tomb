use super::ops::{DeviceOp, DeviceOpError, DeviceOpKind, DeviceOpStatement, IdentityRef};
use crate::identity::{Ed25519Signer, PeerKey, Signature};
use crate::social::UnixMillis;

pub fn device_op_statement_bytes(statement: &DeviceOpStatement) -> Result<Vec<u8>, DeviceOpError> {
    let mut deps: Vec<_> = statement.deps.iter().map(String::as_str).collect();
    deps.sort_unstable();
    let mut value = serde_json::to_value(statement)?;
    value["domain"] = "haruspex/device-op/v1".into();
    value["deps"] = serde_json::to_value(deps)?;
    Ok(crate::record::canonical_json(&value)?.into_bytes())
}

pub fn device_op_id(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

#[non_exhaustive]
pub enum NewDevice<'a> {
    Signer(&'a Ed25519Signer),
    Accepted {
        key: &'a PeerKey,
        accepted: Signature,
    },
}

fn add_statement(
    identity: &IdentityRef,
    by: &PeerKey,
    key: &PeerKey,
    deps: Vec<String>,
    at: UnixMillis,
    label: Option<String>,
) -> DeviceOpStatement {
    DeviceOpStatement {
        identity: identity.clone(),
        kind: DeviceOpKind::AddKey,
        key: key.clone(),
        by: by.clone(),
        deps,
        at,
        label,
        rules: None,
        unknown_kind: None,
        extensions: Default::default(),
    }
}

fn signing_bytes(statement: &DeviceOpStatement) -> Result<Vec<u8>, DeviceOpError> {
    if !statement.valid() {
        return Err(DeviceOpError::Malformed(statement.kind));
    }
    device_op_statement_bytes(statement)
}

/// the new device signs the proposed add without handing out its private key.
pub fn accept_add_key(
    identity: &IdentityRef,
    by: &PeerKey,
    signer: &Ed25519Signer,
    deps: Vec<String>,
    at: UnixMillis,
    label: Option<String>,
) -> Result<Signature, DeviceOpError> {
    let statement = add_statement(identity, by, signer.key(), deps, at, label);
    Ok(signer.sign(&signing_bytes(&statement)?))
}

fn sign(
    mut statement: DeviceOpStatement,
    signer: &Ed25519Signer,
    acceptance: impl FnOnce(&[u8]) -> Option<Signature>,
) -> Result<DeviceOp, DeviceOpError> {
    statement.deps.sort_unstable();
    let bytes = signing_bytes(&statement)?;
    Ok(DeviceOp {
        id: device_op_id(&bytes),
        statement,
        signature: signer.sign(&bytes),
        accepted: acceptance(&bytes),
    })
}

/// genesis has a fixed clock value so a key has a canonical starting point.
pub fn create_genesis(signer: &Ed25519Signer) -> Result<DeviceOp, DeviceOpError> {
    sign(
        DeviceOpStatement {
            identity: signer.key().clone(),
            kind: DeviceOpKind::Genesis,
            key: signer.key().clone(),
            by: signer.key().clone(),
            deps: Vec::new(),
            at: UnixMillis::new(0).unwrap(),
            label: None,
            rules: None,
            unknown_kind: None,
            extensions: Default::default(),
        },
        signer,
        |_| None,
    )
}

pub fn create_add_key(
    identity: &IdentityRef,
    signer: &Ed25519Signer,
    new_device: NewDevice<'_>,
    deps: Vec<String>,
    at: UnixMillis,
    label: Option<String>,
) -> Result<DeviceOp, DeviceOpError> {
    let key = match &new_device {
        NewDevice::Signer(signer) => signer.key(),
        NewDevice::Accepted { key, .. } => key,
    };
    let statement = add_statement(identity, signer.key(), key, deps, at, label);
    sign(statement, signer, |bytes| {
        Some(match new_device {
            NewDevice::Signer(new_device) => new_device.sign(bytes),
            NewDevice::Accepted { accepted, .. } => accepted,
        })
    })
}

pub fn create_remove_key(
    identity: &IdentityRef,
    signer: &Ed25519Signer,
    key: &PeerKey,
    deps: Vec<String>,
    at: UnixMillis,
) -> Result<DeviceOp, DeviceOpError> {
    change_key(identity, signer, key, deps, at, DeviceOpKind::RemoveKey)
}

pub fn create_restore_key(
    identity: &IdentityRef,
    signer: &Ed25519Signer,
    key: &PeerKey,
    deps: Vec<String>,
    at: UnixMillis,
) -> Result<DeviceOp, DeviceOpError> {
    change_key(identity, signer, key, deps, at, DeviceOpKind::RestoreKey)
}

/// sets the label of an active device of the identity; any active device may sign it.
pub fn create_rename_key(
    identity: &IdentityRef,
    signer: &Ed25519Signer,
    key: &PeerKey,
    deps: Vec<String>,
    at: UnixMillis,
    label: String,
) -> Result<DeviceOp, DeviceOpError> {
    let mut statement = DeviceOpStatement::key_change(
        identity,
        signer.key(),
        key,
        deps,
        at,
        DeviceOpKind::RenameKey,
    );
    statement.label = Some(label);
    sign(statement, signer, |_| None)
}

fn change_key(
    identity: &IdentityRef,
    signer: &Ed25519Signer,
    key: &PeerKey,
    deps: Vec<String>,
    at: UnixMillis,
    kind: DeviceOpKind,
) -> Result<DeviceOp, DeviceOpError> {
    sign(
        DeviceOpStatement::key_change(identity, signer.key(), key, deps, at, kind),
        signer,
        |_| None,
    )
}

impl DeviceOpStatement {
    pub(crate) fn key_change(
        identity: &IdentityRef,
        by: &PeerKey,
        key: &PeerKey,
        mut deps: Vec<String>,
        at: UnixMillis,
        kind: DeviceOpKind,
    ) -> Self {
        deps.sort_unstable();
        Self {
            identity: identity.clone(),
            kind,
            key: key.clone(),
            by: by.clone(),
            deps,
            at,
            label: None,
            rules: None,
            unknown_kind: None,
            extensions: Default::default(),
        }
    }

    pub(crate) fn bytes_for_signing(&self) -> Result<Vec<u8>, DeviceOpError> {
        signing_bytes(self)
    }
}
