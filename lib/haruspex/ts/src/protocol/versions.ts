export const MAX_V = {
  "profile-request": 1,
  "profile-response": 1,
  "friend-request": 1,
  "friend-accept": 1,
  "friend-accept-ack": 1,
  "friend-reject": 1,
  heartbeat: 1,
  "offline-announcement": 1,
  hello: 1,
  "hello-ok": 1,
  "knock-request": 1,
  "knock-ack": 1,
  "knock-outcome": 1,
  "identity-update": 1,
  "acl-change": 1,
  "gossip-digest": 1,
  "blob-seek": 1,
  "blob-offer": 1,
  error: 1,
} as const;

export type CoreMessageType = keyof typeof MAX_V;
