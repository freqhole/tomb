// generated from rust/fixtures/world/world.json and rust/fixtures/world/vocabulary.json; do not edit.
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
    },
    "butch": {
      "name": "butch",
      "bio": "can turn any afternoon into a pickup game.",
      "accent": 4,
      "seed": "butch"
    },
    "irma": {
      "name": "irma",
      "bio": "brings good stories and remembers the little things.",
      "accent": 5,
      "seed": "irma"
    },
    "oona": {
      "name": "oona goosepimple",
      "bio": "finds a little wonder in every ordinary day.",
      "accent": 6,
      "seed": "oona"
    },
    "phil": {
      "name": "phil fumble",
      "bio": "never lets a small mishap spoil a good laugh.",
      "accent": 7,
      "seed": "phil"
    },
    "yard-01": {
      "name": "yard 01",
      "bio": "a generated neighbor for cast tests.",
      "accent": 0,
      "seed": "yard-01"
    },
    "yard-02": {
      "name": "yard 02",
      "bio": "a generated neighbor for cast tests.",
      "accent": 1,
      "seed": "yard-02"
    },
    "yard-03": {
      "name": "yard 03",
      "bio": "a generated neighbor for cast tests.",
      "accent": 2,
      "seed": "yard-03"
    },
    "yard-04": {
      "name": "yard 04",
      "bio": "a generated neighbor for cast tests.",
      "accent": 3,
      "seed": "yard-04"
    },
    "yard-05": {
      "name": "yard 05",
      "bio": "a generated neighbor for cast tests.",
      "accent": 4,
      "seed": "yard-05"
    },
    "yard-06": {
      "name": "yard 06",
      "bio": "a generated neighbor for cast tests.",
      "accent": 5,
      "seed": "yard-06"
    },
    "yard-07": {
      "name": "yard 07",
      "bio": "a generated neighbor for cast tests.",
      "accent": 6,
      "seed": "yard-07"
    },
    "yard-08": {
      "name": "yard 08",
      "bio": "a generated neighbor for cast tests.",
      "accent": 7,
      "seed": "yard-08"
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
    },
    "butch": {
      "reachability": "open",
      "presenceAudience": "friends"
    },
    "irma": {
      "reachability": "open",
      "presenceAudience": "friends"
    },
    "oona": {
      "reachability": "open",
      "presenceAudience": "friends"
    },
    "phil": {
      "reachability": "open",
      "presenceAudience": "friends"
    },
    "yard-01": {
      "reachability": "open",
      "presenceAudience": "friends"
    },
    "yard-02": {
      "reachability": "open",
      "presenceAudience": "friends"
    },
    "yard-03": {
      "reachability": "open",
      "presenceAudience": "friends"
    },
    "yard-04": {
      "reachability": "open",
      "presenceAudience": "friends"
    },
    "yard-05": {
      "reachability": "open",
      "presenceAudience": "friends"
    },
    "yard-06": {
      "reachability": "open",
      "presenceAudience": "friends"
    },
    "yard-07": {
      "reachability": "open",
      "presenceAudience": "friends"
    },
    "yard-08": {
      "reachability": "open",
      "presenceAudience": "friends"
    }
  },
  "seeds": {
    "welcome": {
      "people": {
        "agnes": {
          "name": "agnes",
          "bio": "keeps odd hours and always answers by morning.",
          "accent": 0,
          "seed": "agnes"
        }
      },
      "personas": {
        "agnes": {}
      },
      "friends": [
        {
          "from": "nancy",
          "to": "sluggo",
          "tags": [
            "record club",
            "neighbors"
          ]
        },
        {
          "from": "nancy",
          "to": "fritzi",
          "tags": []
        },
        {
          "from": "nancy",
          "to": "rollo",
          "tags": [
            "neighbors"
          ]
        },
        {
          "from": "nancy",
          "to": "butch",
          "tags": []
        },
        {
          "from": "nancy",
          "to": "irma",
          "tags": [
            "record club"
          ]
        },
        {
          "from": "nancy",
          "to": "oona",
          "tags": []
        },
        {
          "from": "nancy",
          "to": "phil",
          "tags": []
        },
        {
          "from": "nancy",
          "to": "agnes",
          "tags": []
        }
      ],
      "requests": [],
      "ignored": [],
      "groups": [
        {
          "name": "friends of rollo",
          "description": "a small welcome group",
          "accent": 0,
          "owner": "rollo",
          "members": [],
          "pendingInvitees": [
            "nancy"
          ],
          "createdAt": 1798131600000
        },
        {
          "name": "record club",
          "description": "a sample group for record club",
          "accent": 0,
          "owner": "nancy",
          "members": [
            "fritzi",
            "irma",
            "oona"
          ],
          "pendingInvitees": [],
          "createdAt": 1798131600000
        },
        {
          "name": "neighbors",
          "description": "a sample group for neighbors",
          "accent": 0,
          "owner": "nancy",
          "members": [
            "rollo",
            "phil"
          ],
          "pendingInvitees": [],
          "createdAt": 1798131600000
        }
      ],
      "chats": [
        {
          "id": "chat-nancy-rollo",
          "members": [
            "nancy",
            "rollo"
          ],
          "messages": [
            {
              "from": "nancy",
              "text": "i found the tape",
              "at": 1798131900000
            }
          ],
          "readUpTo": {
            "nancy": 1,
            "rollo": 1
          }
        },
        {
          "id": "chat-nancy-sluggo",
          "members": [
            "nancy",
            "sluggo"
          ],
          "messages": [
            {
              "from": "nancy",
              "text": "are we still on for the record swap?",
              "at": 1798131900000
            },
            {
              "from": "sluggo",
              "text": "yes! bring the crates",
              "at": 1798131900001
            }
          ],
          "readUpTo": {
            "nancy": 1,
            "sluggo": 2
          }
        }
      ],
      "shares": [],
      "settings": {
        "nancy": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "sluggo": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "fritzi": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "rollo": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "butch": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "irma": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "oona": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "phil": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "yard-01": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "yard-02": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "yard-03": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "yard-04": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "yard-05": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "yard-06": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "yard-07": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "yard-08": {
          "reachability": "open",
          "presenceAudience": "friends"
        },
        "agnes": {
          "reachability": "open",
          "presenceAudience": "friends"
        }
      },
      "blocks": [
        {
          "owner": "butch",
          "peer": "nancy"
        }
      ],
      "offline": [
        "agnes",
        "oona"
      ],
      "apps": {
        "nancy": [
          "freqhole",
          "skein"
        ],
        "sluggo": [
          "freqhole",
          "record shelf",
          "playlistz"
        ],
        "fritzi": [
          "skein",
          "canvas"
        ],
        "rollo": [
          "freqhole"
        ],
        "agnes": [
          "playlistz"
        ]
      },
      "statuses": {
        "rollo": {
          "emoji": "🚲",
          "text": "out riding",
          "clearAt": 1798135500000
        },
        "irma": {
          "emoji": "💿",
          "text": "sorting the club crates",
          "clearAt": 1798156740000
        },
        "fritzi": {
          "emoji": "✈️",
          "text": "visiting family",
          "clearAt": 1798736700000
        }
      },
      "now": 1798131900000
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
            "/redeem-invite",
            "/ask-access",
            "/approve-access",
            "/deny-access",
            "/invite-link",
            "/remove-member",
            "/leave-app",
            "/mode",
            "/help",
            "/reset",
            "/who",
            "/requests",
            "/approve",
            "/decline",
            "/send-request",
            "/unfriend",
            "/block",
            "/state",
            "/cast"
          ]
        },
        "triggers": [
          {
            "phrase": "got a minute?",
            "match": "exact",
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
            "/mode",
            "/who",
            "/requests",
            "/approve",
            "/decline",
            "/send-request",
            "/state",
            "/cast"
          ]
        },
        "triggers": [
          {
            "phrase": "nice find",
            "match": "exact",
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
        ],
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/who",
            "/requests",
            "/approve",
            "/decline",
            "/send-request",
            "/unfriend",
            "/block",
            "/redeem-invite",
            "/ask-access",
            "/state",
            "/cast"
          ]
        }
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
        "behavior": "noReply",
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/who",
            "/requests",
            "/approve",
            "/decline",
            "/send-request",
            "/redeem-invite",
            "/state",
            "/cast"
          ]
        }
      },
      "appUse": [
        {
          "app": "necropolis",
          "action": "paint",
          "every": "5m"
        }
      ]
    },
    "butch": {
      "friendRequest": {
        "answer": "accept"
      },
      "chat": {
        "behavior": "noReply",
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/state",
            "/status"
          ]
        }
      }
    },
    "irma": {
      "friendRequest": {
        "answer": "accept"
      },
      "chat": {
        "behavior": "noReply",
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/state",
            "/status"
          ]
        }
      }
    },
    "oona": {
      "friendRequest": {
        "answer": "accept"
      },
      "chat": {
        "behavior": "noReply",
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/state",
            "/status"
          ]
        }
      }
    },
    "phil": {
      "friendRequest": {
        "answer": "accept"
      },
      "chat": {
        "behavior": "noReply",
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/state",
            "/status"
          ]
        }
      }
    },
    "yard-01": {
      "friendRequest": {
        "answer": "never"
      },
      "chat": {
        "behavior": "noReply",
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/state",
            "/status",
            "/approve",
            "/ask-access",
            "/redeem-invite",
            "/leave-app"
          ]
        }
      }
    },
    "yard-02": {
      "friendRequest": {
        "answer": "never"
      },
      "chat": {
        "behavior": "noReply",
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/state",
            "/status",
            "/approve",
            "/ask-access",
            "/redeem-invite",
            "/leave-app"
          ]
        }
      }
    },
    "yard-03": {
      "friendRequest": {
        "answer": "never"
      },
      "chat": {
        "behavior": "noReply",
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/state",
            "/status",
            "/approve",
            "/ask-access",
            "/redeem-invite",
            "/leave-app"
          ]
        }
      }
    },
    "yard-04": {
      "friendRequest": {
        "answer": "never"
      },
      "chat": {
        "behavior": "noReply",
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/state",
            "/status",
            "/approve",
            "/ask-access",
            "/redeem-invite",
            "/leave-app"
          ]
        }
      }
    },
    "yard-05": {
      "friendRequest": {
        "answer": "never"
      },
      "chat": {
        "behavior": "noReply",
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/state",
            "/status",
            "/approve",
            "/ask-access",
            "/redeem-invite",
            "/leave-app"
          ]
        }
      }
    },
    "yard-06": {
      "friendRequest": {
        "answer": "never"
      },
      "chat": {
        "behavior": "noReply",
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/state",
            "/status",
            "/approve",
            "/ask-access",
            "/redeem-invite",
            "/leave-app"
          ]
        }
      }
    },
    "yard-07": {
      "friendRequest": {
        "answer": "never"
      },
      "chat": {
        "behavior": "noReply",
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/state",
            "/status",
            "/approve",
            "/ask-access",
            "/redeem-invite",
            "/leave-app"
          ]
        }
      }
    },
    "yard-08": {
      "friendRequest": {
        "answer": "never"
      },
      "chat": {
        "behavior": "noReply",
        "commands": {
          "scope": "owner",
          "enabled": [
            "/help",
            "/state",
            "/status",
            "/approve",
            "/ask-access",
            "/redeem-invite",
            "/leave-app"
          ]
        }
      }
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
  "/redeem-invite",
  "/ask-access",
  "/approve-access",
  "/deny-access",
  "/invite-link",
  "/remove-member",
  "/leave-app",
  "/mode",
  "/help",
  "/reset",
  "/who",
  "/requests",
  "/approve",
  "/decline",
  "/send-request",
  "/unfriend",
  "/block",
  "/state",
  "/cast"
] as const;
