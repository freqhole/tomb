//! social-owned schemas for TypeScript generation.

use zod_gen::ZodGenerator;

use crate::identity::PeerKey;

use super::{
    Avatar, FriendOutcome, FriendRequestStatus, OutboundRequest, OutboundRequestBody, PartyRef,
    PendingRequest, PendingRequestBody, ProfileCard, RelayedOutcome, RelayedOutcomeBody,
    RelayedRequest, RelayedRequestBody, RequestId, UnixMillis,
};

pub fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<Avatar>("Avatar");
    generator.add_schema::<PeerKey>("PeerKey");
    generator.add_schema::<PartyRef>("PartyRef");
    generator.add_schema::<ProfileCard>("ProfileCard");
    generator.add_schema::<FriendRequestStatus>("FriendRequestStatus");
    generator.add_schema::<FriendOutcome>("FriendOutcome");
    generator.add_schema::<RequestId>("RequestId");
    generator.add_schema::<UnixMillis>("UnixMillis");
    generator.add_schema::<PendingRequest>("PendingRequest");
    generator.add_schema::<PendingRequestBody>("PendingRequestBody");
    generator.add_schema::<OutboundRequest>("OutboundRequest");
    generator.add_schema::<OutboundRequestBody>("OutboundRequestBody");
    generator.add_schema::<RelayedRequest>("RelayedRequest");
    generator.add_schema::<RelayedRequestBody>("RelayedRequestBody");
    generator.add_schema::<RelayedOutcome>("RelayedOutcome");
    generator.add_schema::<RelayedOutcomeBody>("RelayedOutcomeBody");
}
