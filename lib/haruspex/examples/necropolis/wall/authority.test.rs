use super::*;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use haruspex::{
    acl::{RoleGrant, Subject},
    group::Group,
    testing::{
        evaluator_fixture,
        peer::{cast_key, CastName},
    },
};
use serde_json::{json, Value};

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

#[test]
fn shared_ops_fixture_agrees_on_every_cell() {
    let fixture: Value = serde_json::from_str(include_str!("ops.json")).unwrap();
    let logo: Vec<String> = serde_json::from_str(include_str!("logo.json")).unwrap();
    let mut board = Board::new(image(&fixture["initial"]), 0).unwrap();
    for step in fixture["steps"].as_array().unwrap() {
        let result = if step["op"] == "reset" {
            board.reset(image(&step["image"]))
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
        let mut cells: Vec<Value> = (0..4096)
            .map(|i| {
                let color = if expected["base"] == "black" {
                    "#000000".to_owned()
                } else {
                    format!("#{}", &logo[i / 64][(i % 64) * 6..(i % 64) * 6 + 6])
                };
                json!({ "color": color, "seq": 0 })
            })
            .collect();
        for cell in expected["cells"].as_array().unwrap() {
            let index = number(&cell["y"]) as usize * 64 + number(&cell["x"]) as usize;
            cells[index] = json!({ "color": cell["color"], "seq": cell["seq"] });
        }
        assert_eq!(
            board.snapshot(),
            json!({ "generation": expected["generation"], "cells": cells })
        );
    }
}

#[test]
fn packed_snapshot_keeps_full_rgb_and_fits_in_one_frame() {
    let mut board = Board::new(Image::Black, 2).unwrap();
    board.paint(2, 0, 0, "#0123ab", 27).unwrap();
    let packed = board.packed_snapshot().unwrap();
    assert_eq!(packed["generation"], 2);
    assert_eq!(packed["seq"], 27);
    let colors = packed["colors"].as_str().unwrap();
    assert_eq!(colors.len(), 16_384);
    assert!(colors.starts_with("ASOr"));
    let bytes = STANDARD.decode(colors).unwrap();
    assert_eq!(bytes.len(), 4096 * 3);
    assert_eq!(&bytes[..3], &[1, 0x23, 0xab]);
    assert!(bytes[3..].iter().all(|byte| *byte == 0));
    assert!(
        json!({"type": "wall:data", "v": 1, "body": packed})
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
    let authority = WallAuthority::new(fx.evaluator, Arc::new(Mutex::new(()))).unwrap();
    let paint = |generation, x, y| Operation::Paint {
        generation,
        x,
        y,
        color: "#ABCDEF".into(),
    };

    let view = authority.apply(Operation::View, &viewer).await.unwrap();
    assert_eq!(view.board.cells.len(), 4096);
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
    assert_eq!(restored.board, Board::new(Image::Logo, 2).unwrap());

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
