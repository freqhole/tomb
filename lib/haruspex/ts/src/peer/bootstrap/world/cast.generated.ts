// packaged mirror of the shared rust/fixtures/world/cast.json; seed.test.ts checks for drift.
export const castWorld = {
  "version": 2,
  "people": {
    "nancy": { "name": "nancy", "bio": "always has a plan and a spare snack to share.", "accent": 0, "seed": "nancy" },
    "sluggo": { "name": "sluggo", "bio": "likes a slow morning and a fast game of tag.", "accent": 1, "seed": "sluggo" },
    "fritzi": { "name": "fritzi", "bio": "knows how to make everyone feel at home.", "accent": 2, "seed": "fritzi" },
    "rollo": { "name": "rollo", "bio": "loves sharing his latest finds with friends.", "accent": 3, "seed": "rollo" }
  },
  "friends": [
    { "from": "nancy", "to": "sluggo", "tags": ["neighbors", "record club"] },
    { "from": "rollo", "to": "nancy", "tags": [] }
  ],
  "requests": [
    { "from": "fritzi", "to": "nancy" }
  ],
  "groups": [
    {
      "name": "record club",
      "description": "records and listening notes",
      "accent": 1,
      "owner": "nancy",
      "members": ["sluggo"],
      "pendingInvitees": [],
      "createdAt": 1700000000000
    },
    {
      "name": "neighbors",
      "description": "good things from nearby",
      "accent": 3,
      "owner": "rollo",
      "members": [],
      "pendingInvitees": ["nancy"],
      "createdAt": 1700000000000
    }
  ],
  "settings": {
    "nancy": { "reachability": "friends", "presenceAudience": "friends" },
    "sluggo": { "reachability": "friends", "presenceAudience": "friends" },
    "fritzi": { "reachability": "open", "presenceAudience": "nobody" },
    "rollo": { "reachability": "open", "presenceAudience": "everyone" }
  }
};
