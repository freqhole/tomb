// generated from rust/fixtures/world/world.json and rust/fixtures/scenarios/vocabulary.json; do not edit.
export const world = {
  "version": 7,
  "people": {
    "nancy": {
      "name": "nancy",
      "bio": "always has a plan and a spare snack to share.",
      "accent": 0,
      "seed": "nancy",
      "status": {
        "text": "planning a picnic",
        "emoji": "🧺"
      }
    },
    "sluggo": {
      "name": "sluggo",
      "bio": "likes a slow morning and a fast game of tag.",
      "accent": 1,
      "seed": "sluggo",
      "status": {
        "text": "napping, back after lunch"
      }
    },
    "fritzi": {
      "name": "fritzi",
      "bio": "knows how to make everyone feel at home.",
      "accent": 2,
      "seed": "fritzi"
    },
    "rollo": {
      "name": "rollo",
      "bio": "loves sharing his latest finds with friends.",
      "accent": 3,
      "seed": "rollo"
    }
  },
  "friends": [
    {
      "from": "nancy",
      "to": "sluggo",
      "tags": [
        "neighbors",
        "record club"
      ]
    },
    {
      "from": "rollo",
      "to": "nancy",
      "tags": []
    }
  ],
  "requests": [
    {
      "from": "fritzi",
      "to": "nancy"
    }
  ],
  "ignored": [
    {
      "owner": "sluggo",
      "requester": "fritzi"
    }
  ],
  "groups": [
    {
      "name": "record club",
      "description": "records and listening notes",
      "accent": 1,
      "owner": "nancy",
      "members": [
        "sluggo"
      ],
      "pendingInvitees": [],
      "createdAt": 1700000000000
    },
    {
      "name": "neighbors",
      "description": "good things from nearby",
      "accent": 3,
      "owner": "rollo",
      "members": [],
      "pendingInvitees": [
        "nancy"
      ],
      "createdAt": 1700000000000
    }
  ],
  "chats": [
    {
      "id": "chat-nancy-sluggo",
      "members": [
        "nancy",
        "sluggo"
      ],
      "messages": [
        {
          "from": "sluggo",
          "text": "are you coming to the record swap on saturday?",
          "at": 1700000000000
        },
        {
          "from": "nancy",
          "text": "yes! i'll bring snacks.",
          "at": 1700000060000
        },
        {
          "from": "sluggo",
          "text": "perfect, i'll save you a seat.",
          "at": 1700000120000
        }
      ],
      "readUpTo": {
        "nancy": 2,
        "sluggo": 3
      }
    },
    {
      "id": "chat-nancy-rollo",
      "members": [
        "nancy",
        "rollo"
      ],
      "messages": [
        {
          "from": "rollo",
          "text": "found a great old map at the flea market.",
          "at": 1700000300000
        },
        {
          "from": "rollo",
          "text": "want to see it this week?",
          "at": 1700000360000
        }
      ],
      "readUpTo": {
        "nancy": 0,
        "rollo": 2
      }
    }
  ],
  "shares": [
    {
      "id": "record-swap",
      "from": "sluggo",
      "to": "nancy",
      "app": "radio",
      "title": "record swap playlist",
      "payloadRef": {
        "target": "app",
        "url": "radio://playlist/record-swap"
      }
    },
    {
      "id": "flea-market",
      "from": "rollo",
      "to": "nancy",
      "app": "maps",
      "title": "flea market map",
      "payloadRef": {
        "target": "web",
        "url": "https://example.com/maps/flea-market"
      }
    }
  ],
  "settings": {
    "nancy": {
      "reachability": "friends",
      "presenceAudience": "friends"
    },
    "sluggo": {
      "reachability": "friends",
      "presenceAudience": "friends"
    },
    "fritzi": {
      "reachability": "open",
      "presenceAudience": "nobody"
    },
    "rollo": {
      "reachability": "open",
      "presenceAudience": "everyone"
    }
  },
  "personas": {
    "nancy": {
      "friendRequest": {
        "answer": "accept"
      },
      "chat": {
        "behavior": "reply",
        "replies": [
          "hey! let's make a plan."
        ],
        "commands": {
          "scope": "owner",
          "enabled": [
            "/accept-next",
            "/decline-next",
            "/ignore-next",
            "/delay",
            "/status",
            "/offline",
            "/online",
            "/paint",
            "/share-wall",
            "/mode",
            "/help",
            "/reset"
          ]
        },
        "triggers": [
          {
            "phrase": "got a minute?",
            "reply": "always, what's up?"
          }
        ]
      }
    },
    "sluggo": {
      "friendRequest": {
        "answer": "delayed",
        "decision": "decline",
        "after": "30s"
      },
      "chat": {
        "behavior": "emoji",
        "reactions": [
          "heart"
        ],
        "commands": {
          "scope": "anyone",
          "enabled": [
            "/help",
            "/mode"
          ]
        },
        "triggers": [
          {
            "phrase": "nice find",
            "reaction": "heart"
          }
        ]
      }
    },
    "fritzi": {
      "friendRequest": {
        "answer": "never"
      },
      "chat": {
        "behavior": "cycle",
        "replies": [
          "hi there!",
          "how's your day going?"
        ],
        "reactions": [
          "laughing",
          "heart"
        ]
      },
      "presence": {
        "behavior": "flap",
        "onlineFor": "30s",
        "offlineFor": "10s"
      }
    },
    "rollo": {
      "friendRequest": {
        "answer": "decline"
      },
      "chat": {
        "behavior": "noReply"
      },
      "appUse": [
        {
          "app": "necropolis",
          "action": "paint",
          "every": "5m"
        }
      ]
    }
  }
} as const;
export const personaCommandNames = [
  "/accept-next",
  "/decline-next",
  "/ignore-next",
  "/delay",
  "/status",
  "/offline",
  "/online",
  "/paint",
  "/share-wall",
  "/mode",
  "/help",
  "/reset"
] as const;
