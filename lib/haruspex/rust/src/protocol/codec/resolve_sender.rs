use crate::devices::{DeviceSet, DeviceStatus, IdentityRef};
use crate::identity::PeerKey;

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub enum SenderResolution<'a> {
    OwnSibling,
    Friend(&'a IdentityRef),
    Removed(&'a IdentityRef),
    Suspended(&'a IdentityRef),
    Unknown,
}

pub fn resolve_sender<'a>(
    device: &PeerKey,
    own: &'a IdentityRef,
    own_set: Option<&DeviceSet>,
    friends: &'a [DeviceSet],
) -> SenderResolution<'a> {
    let status = |set: &DeviceSet| {
        set.devices
            .iter()
            .find(|entry| &entry.key == device)
            .map(|entry| {
                if set.retired {
                    DeviceStatus::Removed
                } else {
                    entry.status
                }
            })
    };
    match own_set.filter(|set| &set.identity == own).and_then(status) {
        Some(DeviceStatus::Active) => return SenderResolution::OwnSibling,
        Some(DeviceStatus::Removed) => return SenderResolution::Removed(own),
        Some(DeviceStatus::Suspended) => return SenderResolution::Suspended(own),
        _ => {}
    }
    if let Some(set) = friends
        .iter()
        .find(|set| status(set) == Some(DeviceStatus::Removed))
    {
        return SenderResolution::Removed(&set.identity);
    }
    if let Some(set) = friends
        .iter()
        .find(|set| status(set) == Some(DeviceStatus::Suspended))
    {
        return SenderResolution::Suspended(&set.identity);
    }
    let mut active = friends
        .iter()
        .filter(|set| status(set) == Some(DeviceStatus::Active));
    match (active.next(), active.next()) {
        (Some(friend), None) => SenderResolution::Friend(&friend.identity),
        _ => SenderResolution::Unknown,
    }
}
