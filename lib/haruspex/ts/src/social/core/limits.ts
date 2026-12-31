// how much of each social collection one identity keeps, in one table. an app moves a value through
// `PeerOptions.limits`, and `resolveLimits` keeps it between the policy floor and ceiling. the
// ceilings that equal a record bound (group members, pending invites, tags per friend) are also what
// a stored or synced record may hold, so raising one is a record change, not a policy change.
//
// | limit               | default | floor | ceiling | where it comes from                                         |
// | ------------------- | ------- | ----- | ------- | ----------------------------------------------------------- |
// | friends             | 1000    | 1     | 5000    | decision taken; ceiling is the device link bundle (5000 edges) |
// | groups              | 64      | 1     | 256     | the group limit; groups owned plus groups joined            |
// | groupMembers        | 256     | 1     | 256     | members plus pending invites of one owned group (record)    |
// | pendingInvites      | 32      | 1     | 32      | invites sent from owned groups and unanswered (record)      |
// | pendingRequests     | 100     | 1     | 1000    | the pending request cap; past it the oldest is ignored      |
// | tagsPerFriend       | 16      | 1     | 16      | tags on one friend (record)                                 |
// | tags                | 64      | 1     | 256     | decision taken; distinct tags over all friends              |
// | inboxItems          | 500     | 1     | 5000    | decision taken; not enforced until the inbox joins the peer |
// | shares              | 200     | 1     | 1000    | decision taken; not enforced until shares join the peer     |
// | notificationDisplay | 99      | 9     | 999     | the badge count cap: a larger count shows as "99+"          |
// | chatText            | 4000    | 1     | 4000    | characters in one chat message (record)                     |
// | chatPending         | 200     | 1     | 200     | chat messages queued unsent in one thread                   |
// | chatThreads         | 1000    | 1     | 5000    | chat threads kept; the same numbers as friends              |
// | outboxPending       | 500     | 1     | 500     | waiting requests; a friend's first one is outside it        |
// | outboxPerTarget     | 50      | 1     | 50      | local requests waiting on one target identity               |
// | receivedInvites     | 32      | 1     | 256     | group invitations received and not answered                 |

export interface SocialLimits {
  readonly friends: number;
  readonly groups: number;
  readonly groupMembers: number;
  readonly pendingInvites: number;
  readonly pendingRequests: number;
  readonly tagsPerFriend: number;
  readonly tags: number;
  readonly inboxItems: number;
  readonly shares: number;
  readonly notificationDisplay: number;
  readonly chatText: number;
  readonly chatPending: number;
  readonly chatThreads: number;
  readonly outboxPending: number;
  readonly outboxPerTarget: number;
  readonly receivedInvites: number;
  /** days from resolution before accepted, declined and ignored requests are cleared. */
  readonly resolvedRequestRetentionDays: number;
  /** days from the last explicit ignore before the identity can send new requests again. */
  readonly ignoredIdentityRetentionDays: number;
}

export type SocialLimitName = keyof SocialLimits;

export const REQUEST_DAY_MS = 86_400_000;

export const DEFAULT_SOCIAL_LIMITS: SocialLimits = {
  friends: 1000, groups: 64, groupMembers: 256, pendingInvites: 32, pendingRequests: 100,
  tagsPerFriend: 16, tags: 64, inboxItems: 500, shares: 200, notificationDisplay: 99,
  chatText: 4000, chatPending: 200, chatThreads: 1000,
  outboxPending: 500, outboxPerTarget: 50, receivedInvites: 32,
  resolvedRequestRetentionDays: 90, ignoredIdentityRetentionDays: 365,
};

export const SOCIAL_LIMIT_BOUNDS: { readonly [Name in SocialLimitName]: { readonly min: number; readonly max: number } } = {
  friends: { min: 1, max: 5000 },
  groups: { min: 1, max: 256 },
  groupMembers: { min: 1, max: 256 },
  pendingInvites: { min: 1, max: 32 },
  pendingRequests: { min: 1, max: 1000 },
  tagsPerFriend: { min: 1, max: 16 },
  tags: { min: 1, max: 256 },
  inboxItems: { min: 1, max: 5000 },
  shares: { min: 1, max: 1000 },
  notificationDisplay: { min: 9, max: 999 },
  chatText: { min: 1, max: 4000 },
  chatPending: { min: 1, max: 200 },
  chatThreads: { min: 1, max: 5000 },
  outboxPending: { min: 1, max: 500 },
  outboxPerTarget: { min: 1, max: 50 },
  receivedInvites: { min: 1, max: 256 },
  resolvedRequestRetentionDays: { min: 1, max: 3650 },
  ignoredIdentityRetentionDays: { min: 1, max: 3650 },
};

/** the current size of each collection the peer enforces a limit on. */
export interface SocialLimitCounts {
  readonly friends: number;
  readonly groups: number;
  readonly pendingInvites: number;
  readonly receivedInvites: number;
  readonly pendingRequests: number;
  readonly tags: number;
}

/** a command that would grow a collection past its limit; nothing was written. */
export interface LimitReached {
  readonly ok: false;
  readonly reason: "limit_reached";
  readonly limit: SocialLimitName;
  readonly max: number;
  readonly current: number;
  readonly detail: string;
}

/** the defaults with the app's values, each truncated and kept within its bounds; a value that is not a number is ignored. */
export function resolveLimits(override: Partial<SocialLimits> = {}): SocialLimits {
  const entries = Object.entries(DEFAULT_SOCIAL_LIMITS).map(([name, fallback]) => {
    const { min, max } = SOCIAL_LIMIT_BOUNDS[name as SocialLimitName];
    const value = override[name as SocialLimitName];
    return [name, typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(Math.trunc(value), min), max) : fallback];
  });
  return Object.fromEntries(entries) as unknown as SocialLimits;
}

/** a `limit_reached` failure when `current` already uses the whole limit. */
export function checkLimit(limits: SocialLimits, limit: SocialLimitName, current: number): LimitReached | undefined {
  const max = limits[limit];
  return current < max ? undefined
    : { ok: false, reason: "limit_reached", limit, max, current, detail: `${limit} limit reached (${current} of ${max})` };
}
