//! the shared `ticket-exchange-on-connect` scenario (plan 2.3): seal ticket bundles inlined in a
//! friend request and sent by the `haruspex:seal-tickets` exchange, checked by the carrier check
//! and the seal manager. a device's tick publishes only its shared bundle (the last resort); the
//! bundles a step carries are issued to the receiving device. ts runs the same json in
//! `src/seal/tickets.test.ts`.
#![cfg(feature = "seal")]

use std::collections::{BTreeMap, BTreeSet};

use haruspex::protocol::{
    decode_with_registry, encode_with_registry, negotiate, Features, RegisteredMessage,
    SealTicketsMessage, SEAL_TICKETS_FEATURE, SEAL_TICKETS_KINDS,
};
use haruspex::seal::Seal;
use haruspex::social::{attach_tickets, check_ticket_bundles, FRIEND_TICKETS_MAX_BYTES};
use serde_json::{json, Value};

const SCENARIO: &str = include_str!("../fixtures/scenarios/seal/ticket-exchange-on-connect.json");

struct World {
    scenario: Value,
    now: u64,
    managers: BTreeMap<String, Seal>,
    keys: BTreeMap<String, String>,
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn codes(effects: &Value, field: &str) -> Vec<String> {
    effects[field]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            entry[if field == "errors" { "code" } else { "type" }]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect()
}

fn suites(bundles: &[Value]) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    for ticket in bundles
        .iter()
        .flat_map(|bundle| bundle["tickets"].as_array().unwrap())
    {
        *counts
            .entry(ticket["suite"].as_str().unwrap().to_owned())
            .or_default() += 1;
    }
    counts
}

impl World {
    fn identity(&self, device: &str) -> String {
        self.scenario["devices"][device]["me"]["identity"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn call(&mut self, device: &str, method: &str, input: Value) -> Value {
        let manager = self.managers.get_mut(device).unwrap();
        serde_json::from_str(&manager.call(method, &input.to_string())).unwrap()
    }

    fn allowed(&self) -> Value {
        let mut allowed: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for (name, key) in &self.keys {
            allowed
                .entry(self.identity(name))
                .or_default()
                .insert(key.clone());
        }
        json!(allowed)
    }

    /// what a receiving device does with a carrier's tickets: the carrier check, then
    /// `on_tickets` for each bundle it accepts. returns (refusal reasons, manager error codes).
    fn receive(&mut self, step: &Value, to: &str, tickets: &Value) -> (Vec<String>, Vec<String>) {
        let sender = self.identity(step["from"].as_str().unwrap());
        let proven: Vec<String> = match step.get("proven") {
            Some(names) => strings(names)
                .iter()
                .map(|name| self.keys[name].clone())
                .collect(),
            None => self
                .keys
                .iter()
                .filter(|(name, _)| self.identity(name) == sender)
                .map(|(_, key)| key.clone())
                .collect(),
        };
        let checked = check_ticket_bundles(Some(tickets), &sender, &proven);
        let refused = checked
            .refused
            .iter()
            .map(|refusal| {
                serde_json::to_value(refusal.reason)
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect();
        let allowed = self.allowed();
        let mut errors = BTreeSet::new();
        for bundle in checked.accepted {
            let effects = self.call(
                to,
                "on_tickets",
                json!({ "bundle": bundle, "allowed": allowed, "now": self.now }),
            );
            errors.extend(codes(&effects, "errors"));
        }
        (refused, errors.into_iter().collect())
    }

    /// the bundles a step carries: each named device's tickets issued to the step's receiving
    /// device (its own normal tickets plus the shared last resort).
    fn outgoing(&mut self, step: &Value) -> Vec<Value> {
        let to = self.keys[step["to"].as_str().unwrap()].clone();
        let mut bundles: Vec<Value> = strings(&step["bundles"])
            .iter()
            .map(|name| self.issued(name, &to))
            .collect();
        if step["forge"] == json!(true) {
            let bytes = bundles[0]["tickets"][0]["bytes"]
                .as_str()
                .unwrap()
                .to_owned();
            let middle = bytes.len() / 2;
            let flipped = if &bytes[middle..=middle] == "A" {
                "B"
            } else {
                "A"
            };
            bundles[0]["tickets"][0]["bytes"] = json!(format!(
                "{}{flipped}{}",
                &bytes[..middle],
                &bytes[middle + 1..]
            ));
        }
        if let Some(other) = step["swap"].as_str() {
            bundles[0]["tickets"] = self.issued(other, &to)["tickets"].clone();
        }
        if let Some(identity) = step["identity"].as_str() {
            bundles[0]["identity"] = json!(identity);
        }
        bundles
    }

    /// `name`'s bundle for the device key `to`, from its `issue` call (the same unused tickets
    /// each time).
    fn issued(&mut self, name: &str, to: &str) -> Value {
        let effects = self.call(name, "issue", json!({ "device": to, "now": self.now }));
        effects["ask"]
            .as_array()
            .unwrap()
            .iter()
            .find(|ask| ask["type"] == "publish")
            .unwrap_or_else(|| panic!("{name}: no bundle issued"))["bundle"]
            .clone()
    }

    fn run(&mut self, step: &Value) {
        let at = step.to_string();
        let expect_refused = strings(&step["refused"]);
        let expect_errors = strings(&step["errors"]);
        match step["op"].as_str().unwrap() {
            "negotiate" => {
                let features = |name: &Value| -> Features {
                    serde_json::from_value(
                        self.scenario["features"][name.as_str().unwrap()].clone(),
                    )
                    .unwrap()
                };
                let agreed = negotiate(
                    Some(&features(&step["local"])),
                    Some(&features(&step["remote"])),
                );
                assert_eq!(
                    agreed.supports(SEAL_TICKETS_FEATURE).is_some(),
                    step["offer"] == json!(true),
                    "{at}"
                );
            }
            "publish" => {
                let name = step["device"].as_str().unwrap().to_owned();
                let init = self.scenario["devices"][&name].clone();
                self.managers
                    .insert(name.clone(), Seal::from_json(&init.to_string()).unwrap());
                let effects = self.call(&name, "tick", json!({ "now": self.now }));
                let bundle = effects["ask"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|ask| ask["type"] == "publish")
                    .unwrap_or_else(|| panic!("{at}: no publish"))["bundle"]
                    .clone();
                let counts = suites(std::slice::from_ref(&bundle));
                assert_eq!(json!(counts), step["tickets"], "{at}");
                self.keys
                    .insert(name, bundle["device"].as_str().unwrap().to_owned());
            }
            "devices" => {
                let device = step["device"].as_str().unwrap();
                let active: Vec<String> = strings(&step["active"])
                    .iter()
                    .map(|name| self.keys[name].clone())
                    .collect();
                let input =
                    json!({ "identity": step["identity"], "active": active, "now": self.now });
                let effects = self.call(device, "on_devices", input);
                assert_eq!(codes(&effects, "errors"), Vec::<String>::new(), "{at}");
            }
            op @ ("friend_request" | "friend_accept") => {
                let bundles = self.outgoing(step);
                let from = step["from"].as_str().unwrap();
                let mut body = json!({
                    "type": op.replace('_', "-"),
                    "v": 1,
                    "fromNodeId": self.keys[from],
                    "fromUsername": self.identity(from),
                });
                let left =
                    attach_tickets(&mut body, &bundles, step["current_suite"].as_str().unwrap());
                let inlined = body["tickets"].as_array().unwrap().clone();
                assert!(
                    serde_json::to_vec(&inlined).unwrap().len() <= FRIEND_TICKETS_MAX_BYTES,
                    "{at}"
                );
                assert_eq!(json!(suites(&inlined)), step["inlined"], "{at}");
                assert_eq!(json!(left), step["left"], "{at}");
                let tickets = body["tickets"].clone();
                let (refused, errors) = self.receive(step, step["to"].as_str().unwrap(), &tickets);
                assert_eq!((refused, errors), (expect_refused, expect_errors), "{at}");
            }
            "offer" => {
                let offer = SealTicketsMessage::Offer {
                    v: 1,
                    bundles: self.outgoing(step),
                };
                let wire =
                    encode_with_registry(&RegisteredMessage::Registered(offer), SEAL_TICKETS_KINDS)
                        .unwrap();
                let RegisteredMessage::Registered(SealTicketsMessage::Offer { bundles, .. }) =
                    decode_with_registry(wire, SEAL_TICKETS_KINDS).unwrap()
                else {
                    panic!("{at}: not an offer");
                };
                let (refused, errors) =
                    self.receive(step, step["to"].as_str().unwrap(), &json!(bundles));
                assert_eq!((refused, errors), (expect_refused, expect_errors), "{at}");
            }
            "send" => {
                let input = json!({
                    "to": { "type": "person", "id": step["to"] },
                    "content_type": "haruspex:chat",
                    "body": "aGk",
                    "now": self.now,
                });
                let effects = self.call(step["device"].as_str().unwrap(), "send", input);
                assert_eq!(codes(&effects, "errors"), Vec::<String>::new(), "{at}");
                assert!(
                    codes(&effects, "emit").contains(&step["emit"].as_str().unwrap().to_owned()),
                    "{at}"
                );
            }
            op => panic!("unknown op {op}"),
        }
    }
}

#[test]
fn ticket_exchange_on_connect() {
    let scenario: Value = serde_json::from_str(SCENARIO).unwrap();
    let mut world = World {
        now: scenario["now"].as_u64().unwrap(),
        scenario: scenario.clone(),
        managers: BTreeMap::new(),
        keys: BTreeMap::new(),
    };
    for step in scenario["steps"].as_array().unwrap() {
        world.run(step);
    }
}
