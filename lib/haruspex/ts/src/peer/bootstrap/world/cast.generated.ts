// packaged mirror of the shared rust/fixtures/world/cast.json; seed.test.ts checks for drift.
export const castWorld = {
  "version": 5,
  "people": {
    "nancy": { "name": "nancy", "bio": "always has a plan and a spare snack to share.", "accent": 0, "seed": "nancy", "status": { "text": "planning a picnic", "emoji": "\ud83e\uddfa" } },
    "sluggo": { "name": "sluggo", "bio": "likes a slow morning and a fast game of tag.", "accent": 1, "seed": "sluggo", "status": { "text": "napping, back after lunch" } },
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
  "ignored": [
    { "owner": "sluggo", "requester": "fritzi" }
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
  "chats": [
    {
      "id": "chat-nancy-sluggo",
      "members": ["nancy", "sluggo"],
      "messages": [
        { "from": "sluggo", "text": "are you coming to the record swap on saturday?", "at": 1700000000000 },
        { "from": "nancy", "text": "yes! i'll bring snacks.", "at": 1700000060000 },
        { "from": "sluggo", "text": "perfect, i'll save you a seat.", "at": 1700000120000 }
      ],
      "readUpTo": { "nancy": 2, "sluggo": 3 }
    },
    {
      "id": "chat-nancy-rollo",
      "members": ["nancy", "rollo"],
      "messages": [
        { "from": "rollo", "text": "found a great old map at the flea market.", "at": 1700000300000 },
        { "from": "rollo", "text": "want to see it this week?", "at": 1700000360000 }
      ],
      "readUpTo": { "nancy": 0, "rollo": 2 }
    }
  ],
  "settings": {
    "nancy": { "reachability": "friends", "presenceAudience": "friends" },
    "sluggo": { "reachability": "friends", "presenceAudience": "friends" },
    "fritzi": { "reachability": "open", "presenceAudience": "nobody" },
    "rollo": { "reachability": "open", "presenceAudience": "everyone" }
  }
};

// packaged overlay of the shared cast-shares.json fixture, applied to the version 5 base.
export const castShares = {
  "version": 6,
  "shares": [
    { "id": "record-swap", "from": "sluggo", "to": "nancy", "app": "radio", "title": "record swap playlist", "payloadRef": { "target": "app", "url": "radio://playlist/record-swap" } },
    { "id": "flea-market", "from": "rollo", "to": "nancy", "app": "maps", "title": "flea market map", "payloadRef": { "target": "web", "url": "https://example.com/maps/flea-market" } }
  ]
};
