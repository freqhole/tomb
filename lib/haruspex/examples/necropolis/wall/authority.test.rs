use crate::{cast::register_cast_actions, wall::*};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use haruspex::{
    acl::{AclEvaluator, Caller, Role, RoleGrant, Subject},
    group::Group,
    identity::{IdentityStore, PeerKey},
    peer::{AppData, AppSend, Cancel, IdSource, PeerCore, RandomIds},
    social::{Scope, ScopedVerb, Verb},
    testing::{
        evaluator_fixture,
        peer::{cast_key, CastName},
    },
};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::sync::{mpsc, Mutex};

pub(crate) struct Scratch(pub(crate) PathBuf);

impl Scratch {
    pub(crate) fn new() -> Self {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(RandomIds.next("necropolis-test"));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            eprintln!("could not remove test data: {error}");
        }
    }
}

fn image(value: &Value) -> Image {
    match value.as_str().unwrap() {
        "black" => Image::Black,
        "logo" => Image::Logo,
        other => panic!("unknown image {other}"),
    }
}

fn number(value: &Value) -> u64 {
    value.as_u64().unwrap()
}

fn color_hash(board: &Board) -> String {
    let mut hash = 0x811c_9dc5_u32;
    for cell in &board.cells {
        for pair in cell.color.as_bytes()[1..].as_chunks::<2>().0 {
            let byte = u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap();
            hash = (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193);
        }
    }
    format!("{hash:08x}")
}

#[test]
fn shared_init_fixture_matches_logo_cells_for_multiple_seeds() {
    let fixture: Value = serde_json::from_str(include_str!("init.json")).unwrap();
    for entry in fixture["seeds"].as_array().unwrap() {
        let seed = number(&entry["seed"]) as u32;
        let board = Board::new(Image::Logo, 0, seed).unwrap();
        assert_eq!(color_hash(&board), entry["fnv1a"].as_str().unwrap());
        assert_eq!(board.seed, seed);
    }
}

#[test]
fn shared_ops_fixture_agrees_on_every_cell() {
    let fixture: Value = serde_json::from_str(include_str!("ops.json")).unwrap();
    let mut board = Board::new(
        image(&fixture["initial"]),
        0,
        number(&fixture["seed"]) as u32,
    )
    .unwrap();
    for step in fixture["steps"].as_array().unwrap() {
        let result = if step["op"] == "reset" {
            board.reset(image(&step["image"]), number(&step["seed"]) as u32)
        } else {
            board.paint(
                number(&step["generation"]),
                number(&step["x"]) as usize,
                number(&step["y"]) as usize,
                step["color"].as_str().unwrap(),
                number(&step["seq"]),
            )
        };
        if let Some(error) = step["error"].as_str() {
            assert_eq!(format!("{:?}", result.unwrap_err()).to_lowercase(), error);
            continue;
        }
        result.unwrap();
        let expected = &step["expect"];
        let expected_board = Board::new(
            image(&expected["base"]),
            number(&expected["generation"]),
            number(&expected["seed"]) as u32,
        )
        .unwrap();
        let mut cells: Vec<Value> = expected_board
            .cells
            .iter()
            .map(|cell| json!({ "color": cell.color, "seq": cell.seq }))
            .collect();
        for cell in expected["cells"].as_array().unwrap() {
            let index = number(&cell["y"]) as usize * 64 + number(&cell["x"]) as usize;
            cells[index] = json!({ "color": cell["color"], "seq": cell["seq"] });
        }
        assert_eq!(
            board.snapshot(),
            json!({
                "generation": expected["generation"],
                "seed": expected["seed"],
                "cells": cells
            })
        );
    }
}

#[test]
fn packed_snapshot_keeps_full_rgb_and_fits_in_one_frame() {
    let mut board = Board::new(Image::Black, 2, 7).unwrap();
    board.paint(2, 0, 0, "#0123ab", 27).unwrap();
    let packed = board.packed_snapshot().unwrap();
    assert_eq!(packed["generation"], 2);
    assert_eq!(packed["seed"], 7);
    assert_eq!(packed["seq"], 27);
    let colors = packed["colors"].as_str().unwrap();
    assert_eq!(colors.len(), 16_384);
    assert!(colors.starts_with("ASOr"));
    let bytes = STANDARD.decode(colors).unwrap();
    assert_eq!(bytes.len(), 4096 * 3);
    assert_eq!(&bytes[..3], &[1, 0x23, 0xab]);
    assert!(bytes[3..].iter().all(|byte| *byte == 0));
    assert!(
        json!({"type": "necropolis:data", "v": 1, "body": packed})
            .to_string()
            .len()
            < 64 * 1024
    );
}

#[tokio::test]
async fn seeded_identity_resolves_identity_and_active_device_without_guessing() {
    let pool = haruspex::testing::open_in_memory().await;
    let identities = haruspex::testing::identity_store(&pool);
    let grants = Arc::new(haruspex::testing::grant_store(&pool));
    let groups = Arc::new(haruspex::testing::group_store(&pool));
    let commit_lock = Arc::new(Mutex::new(()));
    let authority = Arc::new(
        WallAuthority::new(
            AclEvaluator::new(grants.clone(), groups),
            commit_lock.clone(),
        )
        .unwrap(),
    );
    let host = WallHost {
        authority,
        identities,
        grants,
        commit_lock,
    };
    let identity = cast_key(CastName::Nancy);
    let device = cast_key(CastName::NancyLaptop);
    let unknown = cast_key(CastName::Sluggo);
    host.seed(identity, Some(device), Role::Member)
        .await
        .unwrap();
    let id = host.acl_identity(identity).await.unwrap().unwrap();
    assert_eq!(host.acl_identity(device).await.unwrap(), Some(id));
    assert_eq!(host.acl_identity(unknown).await.unwrap(), None);
    host.seed(identity, Some(device), Role::Viewer)
        .await
        .unwrap();
    assert_eq!(host.acl_identity(identity).await.unwrap(), Some(id));
    let caller = Caller::new("device", Role::Root).with_identity(id);
    let view = host
        .authority
        .apply(Operation::View, &caller)
        .await
        .unwrap();
    assert!(!view.can_paint && !view.can_reset);
    host.seed(unknown, None, Role::Blocked).await.unwrap();
    let blocked = host.acl_identity(unknown).await.unwrap().unwrap();
    let blocked = Caller::new("blocked", Role::Root).with_identity(blocked);
    assert!(matches!(
        host.authority.apply(Operation::View, &blocked).await,
        Err(Error::Denied)
    ));
    host.identities
        .remove_device(&device.canonical_text().unwrap())
        .await
        .unwrap();
    assert_eq!(host.acl_identity(device).await.unwrap(), None);
}

#[tokio::test]
async fn authority_checks_live_access_and_generation() {
    let fx = evaluator_fixture().await;
    let grants = fx.grants.clone();
    let grant = |identity_id, role| RoleGrant {
        subject: Subject::Identity { identity_id },
        resource: resource(),
        role,
        granted_by: "fixture".into(),
        granted_at: 100,
        expires_at: None,
        removed_at: None,
    };
    grants.grant(grant(fx.admin.id, Role::Admin)).await.unwrap();
    grants
        .grant(grant(fx.member.id, Role::Member))
        .await
        .unwrap();
    grants
        .grant(grant(fx.outsider.id, Role::Viewer))
        .await
        .unwrap();
    let caller = |id| Caller::new("authenticated-device", Role::Root).with_identity(id);
    let admin = caller(fx.admin.id);
    let member = caller(fx.member.id);
    let viewer = caller(fx.outsider.id);
    let seed_counter = Arc::new(AtomicU32::new(100));
    let seed_source = {
        let seed_counter = seed_counter.clone();
        move || seed_counter.fetch_add(1, Ordering::Relaxed)
    };
    let authority =
        WallAuthority::create(fx.evaluator, Arc::new(Mutex::new(())), None, seed_source).unwrap();
    let paint = |generation, x, y| Operation::Paint {
        generation,
        x,
        y,
        color: "#ABCDEF".into(),
    };

    let view = authority.apply(Operation::View, &viewer).await.unwrap();
    assert_eq!(view.board.cells.len(), 4096);
    assert_eq!(view.board.seed, 100);
    assert!(!view.can_paint && !view.can_reset);
    assert!(matches!(
        authority.apply(paint(0, 0, 0), &viewer).await,
        Err(Error::Denied)
    ));
    assert!(matches!(
        authority
            .apply(
                Operation::Reset {
                    generation: 0,
                    image: Image::Black
                },
                &viewer
            )
            .await,
        Err(Error::Denied)
    ));

    let painted = authority.apply(paint(0, 0, 0), &member).await.unwrap();
    assert_eq!(painted.board.cells[0].color, "#abcdef");
    assert_eq!(painted.board.cells[0].seq, 1);
    assert!(matches!(
        authority.apply(paint(0, 64, 0), &member).await,
        Err(Error::Board(BoardError::Coordinates))
    ));
    let second = authority.apply(paint(0, 1, 0), &member).await.unwrap();
    assert_eq!(second.board.cells[1].seq, 2);
    assert!(matches!(
        authority
            .apply(
                Operation::Reset {
                    generation: 0,
                    image: Image::Black
                },
                &member
            )
            .await,
        Err(Error::Denied)
    ));

    let cleared = authority
        .apply(
            Operation::Reset {
                generation: 0,
                image: Image::Black,
            },
            &admin,
        )
        .await
        .unwrap();
    assert_eq!(cleared.board.generation, 1);
    assert_eq!(cleared.board.seed, 101);
    assert!(cleared
        .board
        .cells
        .iter()
        .all(|cell| cell.color == "#000000" && cell.seq == 0));
    assert!(matches!(
        authority.apply(paint(0, 0, 0), &member).await,
        Err(Error::Board(BoardError::Generation))
    ));
    assert!(matches!(
        authority
            .apply(
                Operation::Reset {
                    generation: 0,
                    image: Image::Logo
                },
                &admin
            )
            .await,
        Err(Error::Board(BoardError::Generation))
    ));
    let restored = authority
        .apply(
            Operation::Reset {
                generation: 1,
                image: Image::Logo,
            },
            &admin,
        )
        .await
        .unwrap();
    assert_eq!(restored.board.seed, 102);
    assert_eq!(restored.board, Board::new(Image::Logo, 2, 102).unwrap());
    assert_eq!(restored.packed_snapshot().unwrap()["board"]["seed"], 102);

    let mut expired = grant(fx.member.id, Role::Member);
    expired.expires_at = Some(101);
    grants.grant(expired).await.unwrap();
    assert!(matches!(
        authority.apply(Operation::View, &member).await,
        Err(Error::Denied)
    ));
    let mut everyone = grant(fx.outsider.id, Role::Viewer);
    everyone.subject = Subject::Everyone;
    grants.grant(everyone).await.unwrap();
    grants
        .grant(grant(fx.member.id, Role::Blocked))
        .await
        .unwrap();
    assert!(matches!(
        authority.apply(Operation::View, &member).await,
        Err(Error::Denied)
    ));
    assert!(matches!(
        authority.apply(paint(2, 0, 0), &member).await,
        Err(Error::Denied)
    ));
    assert!(matches!(
        authority
            .apply(Operation::View, &Caller::new("unknown", Role::Root))
            .await,
        Err(Error::Denied)
    ));
    assert_eq!(
        authority
            .apply(Operation::View, &viewer)
            .await
            .unwrap()
            .board,
        restored.board
    );
}

#[tokio::test]
async fn wall_name_defaults_to_owner_and_only_admin_can_rename() {
    let fx = evaluator_fixture().await;
    for (identity_id, role) in [(fx.admin.id, Role::Admin), (fx.member.id, Role::Member)] {
        fx.grants
            .grant(RoleGrant {
                subject: Subject::Identity { identity_id },
                resource: resource(),
                role,
                granted_by: "fixture".into(),
                granted_at: 100,
                expires_at: None,
                removed_at: None,
            })
            .await
            .unwrap();
    }
    let authority =
        WallAuthority::with_owner(fx.evaluator, Arc::new(Mutex::new(())), "nancy").unwrap();
    let admin = Caller::new("admin", Role::Admin).with_identity(fx.admin.id);
    let member = Caller::new("member", Role::Member).with_identity(fx.member.id);
    assert_eq!(
        authority.apply(Operation::View, &admin).await.unwrap().name,
        "nancy's wall"
    );
    assert!(matches!(
        authority
            .apply(Operation::Rename { name: "no".into() }, &member)
            .await,
        Err(Error::Denied)
    ));
    assert!(matches!(
        authority
            .apply(
                Operation::Rename {
                    name: " \n ".into()
                },
                &admin
            )
            .await,
        Err(Error::Name)
    ));
    let renamed = authority
        .apply(
            Operation::Rename {
                name: "new wall".into(),
            },
            &admin,
        )
        .await
        .unwrap();
    assert_eq!(renamed.name, "new wall");
    assert_eq!(renamed.revision, 1);
    let snapshot = renamed.packed_snapshot().unwrap();
    assert_eq!(snapshot["name"], "new wall");
    assert_eq!(snapshot["revision"], 1);
    assert_eq!(snapshot["canPaint"], true);
    assert_eq!(snapshot["canReset"], true);
    assert!(snapshot.to_string().len() < 64 * 1024);
}

#[tokio::test]
async fn authenticated_admin_initializes_the_default_name_once() {
    let fx = evaluator_fixture().await;
    for (identity_id, role) in [(fx.admin.id, Role::Admin), (fx.member.id, Role::Member)] {
        fx.grants
            .grant(RoleGrant {
                subject: Subject::Identity { identity_id },
                resource: resource(),
                role,
                granted_by: "fixture".into(),
                granted_at: 100,
                expires_at: None,
                removed_at: None,
            })
            .await
            .unwrap();
    }
    let authority = WallAuthority::new(fx.evaluator, Arc::new(Mutex::new(()))).unwrap();
    let admin = Caller::new("admin", Role::Admin).with_identity(fx.admin.id);
    let member = Caller::new("member", Role::Member).with_identity(fx.member.id);
    let initialize = |username: &str| Operation::InitializeName {
        username: username.into(),
    };
    assert!(matches!(
        authority.apply(initialize("member"), &member).await,
        Err(Error::Denied)
    ));
    let named = authority.apply(initialize("nancy"), &admin).await.unwrap();
    assert_eq!(named.name, "nancy's wall");
    assert_eq!(named.revision, 1);
    let unchanged = authority.apply(initialize("rollo"), &admin).await.unwrap();
    assert_eq!(unchanged.name, "nancy's wall");
    assert_eq!(unchanged.revision, 1);
}

#[tokio::test]
async fn paint_batch_is_authorized_and_committed_atomically() {
    let fx = evaluator_fixture().await;
    for (identity_id, role) in [
        (fx.admin.id, Role::Admin),
        (fx.member.id, Role::Member),
        (fx.outsider.id, Role::Viewer),
    ] {
        fx.grants
            .grant(RoleGrant {
                subject: Subject::Identity { identity_id },
                resource: resource(),
                role,
                granted_by: "fixture".into(),
                granted_at: 100,
                expires_at: None,
                removed_at: None,
            })
            .await
            .unwrap();
    }
    let authority = WallAuthority::new(fx.evaluator, Arc::new(Mutex::new(()))).unwrap();
    let admin = Caller::new("admin", Role::Admin).with_identity(fx.admin.id);
    let member = Caller::new("member", Role::Member).with_identity(fx.member.id);
    let viewer = Caller::new("viewer", Role::Viewer).with_identity(fx.outsider.id);
    let batch = |second_x| Operation::PaintBatch {
        generation: 0,
        cells: vec![
            Paint {
                x: 0,
                y: 0,
                color: "#123456".into(),
            },
            Paint {
                x: second_x,
                y: 0,
                color: "#abcdef".into(),
            },
        ],
    };
    assert!(matches!(
        authority.apply(batch(1), &viewer).await,
        Err(Error::Denied)
    ));
    assert!(matches!(
        authority.apply(batch(64), &member).await,
        Err(Error::Board(BoardError::Coordinates))
    ));
    let unchanged = authority.apply(Operation::View, &member).await.unwrap();
    assert_eq!(unchanged.board.cells[0].seq, 0);
    let painted = authority.apply(batch(1), &member).await.unwrap();
    assert_eq!(painted.board.cells[0].seq, 1);
    assert_eq!(painted.board.cells[1].seq, 2);
    assert!(matches!(
        authority
            .apply(
                Operation::PaintBatch {
                    generation: 0,
                    cells: vec![]
                },
                &member
            )
            .await,
        Err(Error::Board(BoardError::Batch))
    ));
    assert!(matches!(
        authority
            .apply(
                Operation::PaintBatch {
                    generation: 0,
                    cells: (0..513)
                        .map(|_| Paint {
                            x: 0,
                            y: 0,
                            color: "#123456".into()
                        })
                        .collect(),
                },
                &member,
            )
            .await,
        Err(Error::Board(BoardError::Batch))
    ));
    authority
        .apply(
            Operation::Reset {
                generation: 0,
                image: Image::Black,
            },
            &admin,
        )
        .await
        .unwrap();
    assert!(matches!(
        authority.apply(batch(1), &member).await,
        Err(Error::Board(BoardError::Generation))
    ));
}

#[tokio::test]
async fn live_messages_use_deltas_and_resynchronize_after_reset() {
    let fx = evaluator_fixture().await;
    fx.grants
        .grant(RoleGrant {
            subject: Subject::Identity {
                identity_id: fx.admin.id,
            },
            resource: resource(),
            role: Role::Admin,
            granted_by: "fixture".into(),
            granted_at: 100,
            expires_at: None,
            removed_at: None,
        })
        .await
        .unwrap();
    let authority =
        WallAuthority::with_owner(fx.evaluator, Arc::new(Mutex::new(())), "nancy").unwrap();
    let admin = Caller::new("admin", Role::Admin).with_identity(fx.admin.id);
    let initial = authority.apply(Operation::View, &admin).await.unwrap();
    let snapshot = live::message(&initial, None, None).unwrap();
    assert_eq!(snapshot["kind"], "snapshot");
    assert_eq!(snapshot["name"], "nancy's wall");
    let painted = authority
        .apply(
            Operation::Paint {
                generation: 0,
                x: 1,
                y: 2,
                color: "#123456".into(),
            },
            &admin,
        )
        .await
        .unwrap();
    let delta = live::message(&painted, Some(&initial), None).unwrap();
    assert_eq!(delta["kind"], "delta");
    assert_eq!(delta["base"], initial.revision);
    assert_eq!(delta["revision"], painted.revision);
    assert_eq!(
        delta["cells"],
        json!([{ "x": 1, "y": 2, "color": "#123456", "seq": 1 }])
    );
    let reset = authority
        .apply(
            Operation::Reset {
                generation: 0,
                image: Image::Black,
            },
            &admin,
        )
        .await
        .unwrap();
    assert_eq!(
        live::message(&reset, Some(&painted), None).unwrap()["kind"],
        "snapshot"
    );
}

#[test]
fn shared_transport_fixture_matches_requests_and_responses() {
    let fixture: Value = serde_json::from_str(include_str!("transport.json")).unwrap();
    let requests = fixture["requests"].as_array().unwrap();
    assert!(matches!(live::operation(&requests[0]), Ok(Operation::View)));
    assert!(matches!(
        live::operation(&requests[1]),
        Ok(Operation::PaintBatch { generation: 0, .. })
    ));
    assert!(matches!(
        live::operation(&requests[2]),
        Ok(Operation::Reset {
            generation: 0,
            image: Image::Black
        })
    ));
    assert!(matches!(
        live::operation(&requests[3]),
        Ok(Operation::Rename { name }) if name == "new wall"
    ));

    let initial = View {
        board: Board::new(Image::Black, 0, 0).unwrap(),
        name: "nancy's wall".into(),
        revision: 0,
        can_paint: true,
        can_reset: true,
        can_share: true,
    };
    let mut snapshot = live::message(&initial, None, None).unwrap();
    snapshot["results"] = json!([{ "id": "view-1", "error": null }]);
    let mut expected = fixture["snapshot"].clone();
    let character = fixture["blackColors"]["character"].as_str().unwrap();
    let count = fixture["blackColors"]["count"].as_u64().unwrap() as usize;
    expected["board"]["colors"] = json!(character.repeat(count));
    assert_eq!(snapshot, expected);

    let mut painted = initial.clone();
    painted.board.paint(0, 1, 2, "#123456", 1).unwrap();
    painted.revision = 1;
    let mut delta = live::message(&painted, Some(&initial), None).unwrap();
    delta["results"] = json!([{ "id": "paint-1", "error": null }]);
    assert_eq!(delta, fixture["delta"]);
}

#[tokio::test]
async fn live_wall_uses_authenticated_app_data_and_live_access() {
    use haruspex::{
        friend::{FriendDirection, FriendEdge, FriendStatus},
        identity::Ed25519Signer,
        peer::{bootstrap::BootstrapOptions, PeerOptions, PEER_CORE_APP},
        record::{Envelope, Enveloped},
        social::{
            AppGrantBody, DeltaOperation, MemorySocialStore, SenderProfile, SocialDelta,
            SocialRecord, SocialStore,
        },
        testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
    };

    async fn peer(seed: u8, network: &LoopbackNetwork, friends: &[PeerKey]) -> Arc<PeerCore> {
        let signer = Arc::new(Ed25519Signer::from_seed(&[seed; 32]));
        let store = Arc::new(MemorySocialStore::new(signer.key().clone()).unwrap());
        let mut tx = store.begin().await.unwrap();
        let grant = Enveloped::new(
            Envelope::new("peer-core-friends-grant", 1).unwrap(),
            AppGrantBody::new(
                PEER_CORE_APP,
                [Verb::Read, Verb::Write]
                    .into_iter()
                    .map(|verb| {
                        ScopedVerb::new(
                            Scope::Dataset {
                                name: "friends".into(),
                            },
                            verb,
                        )
                    })
                    .collect(),
                1,
                None,
            ),
        )
        .unwrap();
        tx.apply(SocialDelta {
            operations: vec![DeltaOperation::Upsert {
                record: SocialRecord::AppGrant(grant),
            }],
            ..Default::default()
        })
        .await
        .unwrap();
        for (index, key) in friends.iter().enumerate() {
            tx.apply(SocialDelta {
                operations: vec![DeltaOperation::Upsert {
                    record: SocialRecord::FriendEdge(FriendEdge::new(
                        format!("friend-{index}"),
                        Some(key.clone()),
                        None,
                        FriendStatus::Accepted,
                        FriendDirection::Inbound,
                        1,
                    )),
                }],
                ..Default::default()
            })
            .await
            .unwrap();
        }
        tx.commit().await.unwrap();
        let options = PeerOptions::new(
            SenderProfile {
                name: format!("peer-{seed}"),
                bio: None,
                avatar: None,
                accent: None,
            },
            store,
            Arc::new(network.transport_for(signer.key().clone())),
            signer,
            Arc::new(ManualClock::default()),
            Arc::new(SeqIds::new(format!("wall-{seed}"))),
        );
        Arc::new(PeerCore::open(options).unwrap())
    }

    fn listen(peer: &PeerCore) -> (Cancel, mpsc::UnboundedReceiver<AppData>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let cancel = peer
            .for_app(APP)
            .subscribe(Arc::new(move |data| {
                tx.send(data.clone()).unwrap();
            }))
            .unwrap();
        (cancel, rx)
    }

    async fn send(peer: &PeerCore, to: &PeerKey, body: Value) {
        assert_eq!(peer.for_app(APP).send(to, body).await, AppSend::Delivered);
    }

    async fn receive(
        rx: &mut mpsc::UnboundedReceiver<AppData>,
        expected: &str,
        matches: impl Fn(&Value) -> bool,
    ) -> Value {
        // the host batches updates at eight-second intervals.
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let body = rx.recv().await.expect("wall listener closed").body;
                if matches(&body) {
                    return body;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {expected}"))
    }

    async fn receive_id(rx: &mut mpsc::UnboundedReceiver<AppData>, id: &str) -> Value {
        receive(rx, &format!("wall response {id}"), |body| {
            body["results"]
                .as_array()
                .is_some_and(|results| results.iter().any(|result| result["id"] == id))
        })
        .await
    }

    let network = LoopbackNetwork::default();
    let keys: Vec<_> = (1..=5)
        .map(|seed| Ed25519Signer::from_seed(&[seed; 32]).key().clone())
        .collect();
    let authority = peer(1, &network, &keys[1..]).await;
    let member = peer(2, &network, &keys[..1]).await;
    let viewer = peer(3, &network, &keys[..1]).await;
    let admin = peer(4, &network, &keys[..1]).await;
    let blocked = peer(5, &network, &keys[..1]).await;
    let root = Scratch::new();
    let open_host = || async {
        let mut options = BootstrapOptions::new(&root.0);
        Arc::new(WallHost::prepare(&mut options, &root.0).await.unwrap())
    };
    let host = open_host().await;
    for (key, role) in [
        (&keys[1], Role::Member),
        (&keys[2], Role::Viewer),
        (&keys[3], Role::Admin),
        (&keys[4], Role::Blocked),
    ] {
        host.seed(key, None, role).await.unwrap();
    }
    let service = host.clone().start_live(authority.clone()).unwrap();
    let (member_sub, mut member_rx) = listen(&member);
    let (viewer_sub, mut viewer_rx) = listen(&viewer);
    let (admin_sub, mut admin_rx) = listen(&admin);
    let (blocked_sub, mut blocked_rx) = listen(&blocked);
    send(
        &member,
        &keys[0],
        json!({"op": "view", "id": "member-view"}),
    )
    .await;
    send(
        &viewer,
        &keys[0],
        json!({"op": "view", "id": "viewer-view"}),
    )
    .await;
    send(
        &admin,
        &keys[0],
        json!({"op": "view", "id": "admin-view", "username": "nancy"}),
    )
    .await;
    send(
        &blocked,
        &keys[0],
        json!({"op": "view", "id": "blocked-view"}),
    )
    .await;
    assert_eq!(
        receive_id(&mut member_rx, "member-view").await["canPaint"],
        true
    );
    let viewer_snapshot = receive_id(&mut viewer_rx, "viewer-view").await;
    assert_eq!(viewer_snapshot["canPaint"], false);
    assert_eq!(
        receive_id(&mut admin_rx, "admin-view").await["name"],
        "nancy's wall"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(300), blocked_rx.recv())
            .await
            .is_err()
    );

    send(
        &viewer,
        &keys[0],
        json!({"op": "paint", "id": "denied", "generation": 0,
        "cells": [{"x": 4, "y": 5, "color": "#ffffff"}]}),
    )
    .await;
    let viewer_update = receive_id(&mut viewer_rx, "denied").await;
    assert_eq!(viewer_update["notice"], "operation not allowed");

    // a denial resets the viewer's delta baseline; await it before painting.
    let mut actions = crate::cast::AppActions::new();
    register_cast_actions(&mut actions, keys[0].clone());
    let paint = actions["necropolis"]["paint"].clone();
    let cast_paint = tokio::spawn(paint(
        crate::cast::ActionContext {
            member: "member".into(),
            peer: member.clone(),
        },
        [
            ("x".into(), "1".into()),
            ("y".into(), "2".into()),
            ("color".into(), "#123456".into()),
        ]
        .into(),
    ));
    tokio::time::timeout(Duration::from_secs(30), cast_paint)
        .await
        .expect("timed out waiting for cast paint")
        .unwrap()
        .unwrap();
    let viewer_paint = receive(&mut viewer_rx, "viewer paint delta", |body| {
        body["kind"] == "delta"
            && body["cells"].as_array().is_some_and(|cells| {
                cells
                    .iter()
                    .any(|cell| cell["x"] == 1 && cell["y"] == 2 && cell["color"] == "#123456")
            })
    })
    .await;
    assert_eq!(viewer_paint["generation"], 0);

    send(
        &admin,
        &keys[0],
        json!({"op": "reset", "id": "reset", "generation": 0, "image": "black"}),
    )
    .await;
    assert_eq!(
        receive_id(&mut admin_rx, "reset").await["board"]["generation"],
        1
    );
    send(
        &member,
        &keys[0],
        json!({"op": "paint", "id": "stale", "generation": 0,
        "cells": [{"x": 1, "y": 2, "color": "#ffffff"}]}),
    )
    .await;
    assert_eq!(
        receive_id(&mut member_rx, "stale").await["notice"],
        "wall changed; paint again"
    );
    let reset = receive(&mut viewer_rx, "viewer reset snapshot", |body| {
        body["kind"] == "snapshot" && body["board"]["generation"] == 1
    })
    .await;
    assert_eq!(reset["kind"], "snapshot");
    assert_eq!(reset["board"]["generation"], 1);
    send(&viewer, &keys[0], json!({"op": "view", "id": "resync"})).await;
    assert_eq!(
        receive_id(&mut viewer_rx, "resync").await["kind"],
        "snapshot"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(300), blocked_rx.recv())
            .await
            .is_err()
    );

    send(
        &admin,
        &keys[0],
        json!({"op": "rename", "id": "rename", "name": "  new wall  "}),
    )
    .await;
    let renamed = receive_id(&mut admin_rx, "rename").await;
    assert_eq!(renamed["results"], json!([{"id": "rename", "error": null}]));
    assert_eq!(renamed["name"], "new wall");
    let observed = receive(&mut viewer_rx, "viewer rename delta", |body| {
        body["name"] == "new wall"
    })
    .await;
    assert_eq!(observed["kind"], "delta");
    assert_eq!(observed["cells"], json!([]));
    assert_eq!(observed["revision"], renamed["revision"]);

    send(
        &member,
        &keys[0],
        json!({"op": "rename", "id": "member-rename", "name": "another wall"}),
    )
    .await;
    send(
        &admin,
        &keys[0],
        json!({"op": "rename", "id": "invalid-rename", "name": " \n "}),
    )
    .await;
    for (body, id, error) in [
        (
            receive_id(&mut member_rx, "member-rename").await,
            "member-rename",
            "operation not allowed",
        ),
        (
            receive_id(&mut admin_rx, "invalid-rename").await,
            "invalid-rename",
            "invalid wall operation",
        ),
    ] {
        assert_eq!(body["results"], json!([{"id": id, "error": error}]));
        assert_eq!(body["name"], "new wall");
        assert_eq!(body["revision"], renamed["revision"]);
    }

    drop(service);
    authority.shutdown().await.unwrap();
    drop(authority);
    drop(host);

    let authority = peer(1, &network, &keys[1..]).await;
    let service = open_host().await.start_live(authority.clone()).unwrap();
    send(
        &admin,
        &keys[0],
        json!({"op": "view", "id": "reopened-admin", "username": "rollo"}),
    )
    .await;
    send(
        &viewer,
        &keys[0],
        json!({"op": "view", "id": "reopened-viewer"}),
    )
    .await;
    let reopened_admin = receive_id(&mut admin_rx, "reopened-admin").await;
    let reopened_viewer = receive_id(&mut viewer_rx, "reopened-viewer").await;
    for body in [reopened_admin, reopened_viewer] {
        assert_eq!(body["kind"], "snapshot");
        assert_eq!(body["name"], "new wall");
        assert_eq!(body["revision"], 0);
        assert_eq!(body["board"]["generation"], 0);
    }

    drop(service);
    for subscription in [member_sub, viewer_sub, admin_sub, blocked_sub] {
        subscription.cancel();
    }
    for peer in [authority, member, viewer, admin, blocked] {
        peer.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn cast_friendship_uses_the_peer_request_flow() {
    use haruspex::{
        peer::bootstrap::{BootstrapOptions, BootstrapState},
        testing::peer::{open_bootstrap_with_transport, LoopbackNetwork, ManualClock},
        testing::world::cast_seed,
    };

    let network = LoopbackNetwork::default();
    let clock = Arc::new(ManualClock::default());
    let mut options = BootstrapOptions::new("unused");
    options.memory = true;
    options.seed = Some(cast_seed("fritzi").unwrap());
    options.clock = Some(clock.clone());
    options.chat = false;
    let member_bootstrap = open_bootstrap_with_transport(
        options,
        Arc::new(network.transport_for(cast_key(CastName::Fritzi).clone())),
    )
    .await
    .unwrap();
    let BootstrapState::Ready { peer: member } = member_bootstrap.state() else {
        panic!("member not ready")
    };
    let mut options = BootstrapOptions::new("unused");
    options.memory = true;
    options.seed = Some(cast_seed("rollo").unwrap());
    options.clock = Some(clock);
    options.chat = false;
    let wall_bootstrap = open_bootstrap_with_transport(
        options,
        Arc::new(network.transport_for(cast_key(CastName::Rollo).clone())),
    )
    .await
    .unwrap();
    let BootstrapState::Ready { peer: wall } = wall_bootstrap.state() else {
        panic!("wall not ready")
    };
    let allowed = Arc::new(Mutex::new(HashSet::from([
        cast_key(CastName::Fritzi).clone()
    ])));
    let wall_for_accept = wall.clone();
    let accept = tokio::spawn(async move {
        accept_seeded_friends(&wall_for_accept, &allowed)
            .await
            .unwrap();
    });
    connect_cast_member(&member, &wall).await.unwrap();
    connect_cast_member(&member, &wall).await.unwrap();
    accept.abort();
    assert!(accept.await.unwrap_err().is_cancelled());
    member_bootstrap.shutdown().await.unwrap();
    wall_bootstrap.shutdown().await.unwrap();
}

#[tokio::test]
async fn commit_waits_for_a_grant_writer_using_the_same_lock() {
    let fx = evaluator_fixture().await;
    let identity = fx.member.id;
    let grants = fx.grants.clone();
    let grant = |role| RoleGrant {
        subject: Subject::Identity {
            identity_id: identity,
        },
        resource: resource(),
        role,
        granted_by: "fixture".into(),
        granted_at: 100,
        expires_at: None,
        removed_at: None,
    };
    grants.grant(grant(Role::Member)).await.unwrap();
    let lock = Arc::new(Mutex::new(()));
    let authority = Arc::new(WallAuthority::new(fx.evaluator, lock.clone()).unwrap());
    let guard = lock.lock().await;
    let task = tokio::spawn(async move {
        let caller = Caller::new("authenticated-device", Role::Member).with_identity(identity);
        authority
            .apply(
                Operation::Paint {
                    generation: 0,
                    x: 0,
                    y: 0,
                    color: "#123456".into(),
                },
                &caller,
            )
            .await
    });
    grants.grant(grant(Role::Blocked)).await.unwrap();
    drop(guard);
    assert!(matches!(task.await.unwrap(), Err(Error::Denied)));
}

#[tokio::test]
async fn access_groups_cannot_override_minimum_roles_or_admin_reset() {
    let fx = evaluator_fixture().await;
    let grants = fx.grants.clone();
    let groups = fx.groups.clone();
    let member = fx.member.id;
    let role_grant = |role| RoleGrant {
        subject: Subject::Identity {
            identity_id: member,
        },
        resource: resource(),
        role,
        granted_by: "fixture".into(),
        granted_at: 100,
        expires_at: None,
        removed_at: None,
    };
    grants.grant(role_grant(Role::Viewer)).await.unwrap();
    let group = Group {
        id: fx.admin.id,
        name: "wall sharers".into(),
        color: None,
        created_at: 100,
        resource: Some(resource()),
        scopes: ["wall:share", "wall:paint", "wall:reset"]
            .iter()
            .map(|name| ScopedVerb::new(Scope::action(*name), Verb::Write))
            .collect(),
    };
    groups.create_group(group.clone()).await.unwrap();
    groups.add_member(group.id, member, 100).await.unwrap();
    let caller = Caller::new("authenticated-device", Role::Root).with_identity(member);
    let authority = WallAuthority::new(fx.evaluator, Arc::new(Mutex::new(()))).unwrap();
    let view = authority.apply(Operation::View, &caller).await.unwrap();
    assert!(!view.can_paint && !view.can_reset);

    grants.grant(role_grant(Role::Member)).await.unwrap();
    let view = authority.apply(Operation::View, &caller).await.unwrap();
    assert!(view.can_paint && !view.can_reset);
    let access = authority
        .evaluator
        .effective_access(
            member,
            &resource(),
            &[],
            2_000_000_000,
            None,
            &authority.actions,
        )
        .await
        .unwrap()
        .unwrap();
    assert!(access.allows(&Scope::action("wall:share"), Verb::Write));
    assert!(!access.allows(&Scope::action("wall:reset"), Verb::Write));
    groups.remove_member(group.id, member).await.unwrap();
    let access = authority
        .evaluator
        .effective_access(
            member,
            &resource(),
            &[],
            2_000_000_000,
            None,
            &authority.actions,
        )
        .await
        .unwrap()
        .unwrap();
    assert!(!access.allows(&Scope::action("wall:share"), Verb::Write));
}
