use super::*;
use haruspex::{
    acl::{RoleGrant, Subject},
    group::Group,
    testing::evaluator_fixture,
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
