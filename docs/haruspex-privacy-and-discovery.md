# haruspex: privacy and discovery (direction, not yet a design)

planner, 2026-12-22, revised twice after owner review. the owner's point: the core already has the settings; the user must be able to see and change them, and first run must ask. do not invent policy machinery. what is below is only agreed direction; the discovery part is deliberately left open until the experience is designed.

## agreed

- the user decides who can reach them and what they reveal. default is lenient and open; turning off spam and unsolicited requests must be easy; changing a setting back and forth (relaxing for someone you expect) is just using the settings.
- the settings that exist today: reachability (`open | friends | nobody`), presence audience, how requests from strangers are handled (accept rules and the default action), profile disclosure per audience, relay policy. knocks arrive with ACCESS-1. card POL-1 only makes these visible and changeable through the Peer, the social panel settings and the first-run flow, with app locks. no presets, timers or new facts.
- sending a friend request discloses the sender's profile to the receiver as policy allows (default: the whole presentation card), so the receiver can decide. apps and users can narrow it.
- apps set limits and may lock a setting; the user chooses inside them; a user's tighter choice wins over an app default.
- relays carry, they do not vouch. lychgates and friend networks exist to give context about who is asking.
- everything about a stranger's own words is a claim until something the receiver can check backs it.

## open: how people discover each other and see how they connect

the owner wants the receiver to be able to see how a requester connects to their wider network (friends of friends, shared lychgates, shared groups), discovered through the network, not announced by the requester. this needs a design that the user can understand in the interface first, because the ui is critical. the tensions to resolve with the owner:
- who may reveal that two people are connected: a friendship is private to both; showing "you both know K" reveals K's friendship to someone. the existing `presence audience` reserved value `network` hints at the same idea.
- how the question is asked: pull-based and one hop (ask my own friends or my lychgate about one specific key) keeps a friend list from ever being published.
- what the experience looks like on a request card, before any protocol is chosen.
next step is to draft that experience as storybook stories (request card with and without connections, a setting that says who may see my connections), agree it, then derive the model.

## later

lychgate directory and federated search, signed vouches and attestations, advisories: with FED1 (sidebar).
