use std::process::Command;

use haruspex::{
    friend::FriendStatus,
    peer::{IdSource, SealedState},
    social::{FriendRequestStatus, OrderedPage},
    testing::peer::{cast_key, CastName},
};

use super::*;

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let path = std::env::temp_dir().join(RandomIds.next("necropolis-cast-test"));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

#[test]
fn owner_list_persists_as_a_set() -> Result<(), Error> {
    let root = Scratch::new();
    let nancy = cast_key(CastName::Nancy);
    let sluggo = cast_key(CastName::Sluggo);
    let first = nancy.canonical_text()?;
    let second = sluggo.canonical_text()?;
    let keys = [nancy.clone(), sluggo.clone()].into();
    let loaded = Owners::load(&root.0, Some(&format!("{first}, {second},{first}")))?;
    assert_eq!(loaded.keys, keys);
    assert!(!loaded.any);
    assert!(Owners::load(&root.0, Some(&format!("{first},any"))).is_err());
    assert_eq!(Owners::load(&root.0, None)?.keys, keys);
    let bare = first.strip_prefix("ed25519-v1:").unwrap().to_uppercase();
    assert_eq!(
        Owners::load(&root.0, Some(&format!(" {bare} ")))?.keys,
        [nancy.clone()].into()
    );
    assert_eq!(
        fs::read_to_string(root.0.join("owner"))?,
        format!("{first}\n")
    );
    Ok(())
}

#[test]
fn owner_any_only_opens_command_scope_for_this_run() -> Result<(), Error> {
    let root = Scratch::new();
    let path = root.0.join("owner");
    assert!(Owners::load(&root.0, Some("any"))?.any);
    assert!(!path.exists());
    let owner = cast_key(CastName::Nancy).canonical_text()?;
    Owners::load(&root.0, Some(&owner))?;
    let before = fs::read(&path)?;
    let mut open = load_persona("nancy")?;
    let mut restricted = open.clone();
    Owners::load(&root.0, Some("any"))?.prepare_commands(&mut open);
    Owners::load(&root.0, None)?.prepare_commands(&mut restricted);
    let open = open.chat.unwrap().commands.unwrap();
    let restricted = restricted.chat.unwrap().commands.unwrap();
    assert!(matches!(open.scope, CastPersonaCommandScope::Anyone));
    assert!(matches!(restricted.scope, CastPersonaCommandScope::Owner));
    assert_eq!(open.enabled, restricted.enabled);
    assert_eq!(fs::read(&path)?, before);
    Ok(())
}

impl Drop for Scratch {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            eprintln!("could not remove test data: {error}");
        }
    }
}

#[tokio::test]
async fn links_round_trip_and_full_cast_endpoints_survive_restart() -> Result<(), Error> {
    let root = Scratch::new();
    let world: Value = serde_json::from_str(WORLD)?;
    let people = world["people"].as_object().unwrap();
    let data = root.0.join("necropolis/.data");
    let cast = data.join("cast");
    fs::create_dir_all(&data)?;
    fs::write(data.join("keep"), "unrelated example data")?;
    let mut starts = Vec::new();
    for start in 0..3 {
        if start == 2 {
            let result = Command::new("make")
                .args([
                    "-f",
                    concat!(env!("CARGO_MANIFEST_DIR"), "/../../Makefile"),
                    "necropolis-cast-reset",
                ])
                .current_dir(&root.0)
                .output()?;
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            assert!(!cast.exists());
            assert_eq!(
                fs::read_to_string(data.join("keep"))?,
                "unrelated example data"
            );
        }
        let mut hosted = Vec::new();
        let mut lines = Vec::new();
        let mut nodes = HashSet::new();
        let apps = CastApps::open(&cast).await?;
        for (name, person) in people {
            let (mut member, Link { line, json }) = Member::new(
                name,
                person,
                &cast,
                Owners::default(),
                &apps.app_actions,
                PersonaRoster::default(),
                Arc::new(RwLock::new(BTreeMap::new())),
            )
            .await?;
            let fields: Vec<_> = line.split('\t').collect();
            assert_eq!(fields[0], name);
            let node = fields[1].strip_prefix("node id: ").unwrap();
            let key = PeerKey::parse(fields[2].strip_prefix("friend link: ").unwrap())?;
            let snapshot = member.peer.as_ref().unwrap().snapshot().await?;
            assert_eq!(snapshot.social.local_peer, key);
            assert_eq!(json["link"], key.canonical_text()?);
            assert_eq!(json["node"], node);
            assert_eq!(snapshot.device_key.canonical_text()?, node);
            assert!(nodes.insert(node.to_owned()), "duplicate node id");
            assert!(cast.join(name).join("iroh-secret-key").is_file());
            if start == 0 && name == "nancy" {
                let original = member.peer.as_ref().unwrap().clone();
                let expected = original.clone();
                let handler: AppActionHandler = Arc::new(move |context, _| {
                    let expected = expected.clone();
                    Box::pin(async move {
                        assert_eq!(context.member, "nancy");
                        assert!(Arc::ptr_eq(&context.peer, &expected));
                        Ok(())
                    })
                });
                let actions = AppActions::from([(
                    "wall".into(),
                    BTreeMap::from([("paint".into(), handler)]),
                )]);
                let bound = bind_actions(
                    &actions,
                    ActionContext {
                        member: name.clone(),
                        peer: original.clone(),
                    },
                );
                bound["wall"]["paint"](BTreeMap::new()).await?;
                member.control(Control::Pause).await?;
                assert_eq!(
                    original.snapshot().await?.connection,
                    TransportStatus::Offline
                );
                member.control(Control::Resume).await?;
                let reopened = member.peer.as_ref().unwrap();
                assert!(!Arc::ptr_eq(&original, reopened));
                assert_eq!(reopened.snapshot().await?.device_key, snapshot.device_key);
            }
            hosted.push(member);
            lines.push(line);
        }
        let wall = wait_online(&apps.wall_peer).await?;
        let wall_line = describe_link("wall", &wall)?.line;
        let (_, rest) = wall_line.split_once("\tnode id: ").unwrap();
        let (node, link) = rest.split_once("\tfriend link: ").unwrap();
        assert!(nodes.insert(node.to_owned()), "wall shares a cast node id");
        assert_eq!(PeerKey::parse(link)?, wall.social.local_peer);
        assert!(cast.join("apps/wall/iroh-secret-key").is_file());
        assert!(!people.contains_key("wall"));
        lines.push(wall_line);
        for mut member in hosted {
            let (stop, stopping) = watch::channel(());
            stop.send_replace(());
            member.run(stopping).await?;
        }
        apps.wall_peer.shutdown().await?;
        starts.push(lines);
    }
    assert_eq!(starts[0], starts[1]);
    assert!(starts[1]
        .iter()
        .zip(&starts[2])
        .all(|(before, after)| before != after));
    Ok(())
}

#[tokio::test]
async fn real_peer_friends_and_steers_nancy_over_iroh() -> Result<(), Error> {
    steer_nancy_over_iroh(false).await
}

#[tokio::test]
async fn real_unlisted_peer_steers_nancy_in_any_mode() -> Result<(), Error> {
    steer_nancy_over_iroh(true).await
}

#[tokio::test]
async fn real_iroh_owner_routes_approve_all_to_fritzi() -> Result<(), Error> {
    let root = Scratch::new();
    let mut options = BootstrapOptions::new(root.0.join("owner"));
    options.memory = true;
    let owner = open_bootstrap(options).await?;
    owner
        .create_identity(CreateIdentityInput::new("owner"))
        .await?;
    let BootstrapState::Ready { peer } = owner.state() else {
        panic!("owner is not ready");
    };
    let owner_key = wait_online(&peer).await?.social.local_peer;
    let owner_text = owner_key.canonical_text()?;
    let owner_node = owner_text
        .strip_prefix("ed25519-v1:")
        .ok_or("owner is not iroh")?;
    let owners = Owners::load(&root.0, Some(&owner_node.to_uppercase()))?;
    let world: Value = serde_json::from_str(WORLD)?;
    let cast = PersonaRoster::default();
    let routes = Arc::new(RwLock::new(BTreeMap::new()));
    let (mut nancy, nancy_link) = Member::new(
        "nancy",
        &world["people"]["nancy"],
        &root.0,
        owners.clone(),
        &AppActions::new(),
        cast.clone(),
        routes.clone(),
    )
    .await?;
    let (mut fritzi, fritzi_link) = Member::new(
        "fritzi",
        &world["people"]["fritzi"],
        &root.0,
        owners,
        &AppActions::new(),
        cast,
        routes,
    )
    .await?;
    let nancy_link_text = nancy_link
        .line
        .split_once("friend link: ")
        .ok_or("nancy link is missing")?
        .1;
    let nancy_node = nancy_link_text
        .strip_prefix("ed25519-v1:")
        .ok_or("nancy link is not iroh")?;
    let nancy_key = PeerKey::parse(&format!(" {} ", nancy_node.to_uppercase()))?;
    let fritzi_key = PeerKey::parse(
        fritzi_link
            .line
            .split_once("friend link: ")
            .ok_or("fritzi link is missing")?
            .1,
    )?;
    let nancy_peer = nancy.peer.as_ref().unwrap().clone();
    let fritzi_peer = fritzi.peer.as_ref().unwrap().clone();
    let (stop, stopping) = watch::channel(());
    let nancy_host = tokio::spawn(async move { nancy.run(stopping).await });
    let fritzi_stopping = stop.subscribe();
    let fritzi_host = tokio::spawn(async move { fritzi.run(fritzi_stopping).await });

    let result =
        async {
            peer.add_friend(nancy_key.clone(), Some("hello nancy".into()))
                .await?;
            timeout(Duration::from_secs(90), async {
                loop {
                    if peer.snapshot().await?.social.edges.iter().any(|edge| {
                        edge.peer_key.as_ref() == Some(&nancy_key)
                            && edge.status == FriendStatus::Accepted
                    }) {
                        return Ok::<_, Error>(());
                    }
                    sleep(Duration::from_millis(100)).await;
                }
            })
            .await
            .map_err(|_| "nancy did not accept the owner")??;
            peer.add_friend(fritzi_key.clone(), Some("pending for director".into()))
                .await?;
            timeout(Duration::from_secs(90), async {
                loop {
                    if fritzi_peer
                        .snapshot()
                        .await?
                        .social
                        .pending_requests
                        .iter()
                        .any(|request| {
                            request.body.from.key == owner_key
                                && request.body.status == FriendRequestStatus::Pending
                        })
                    {
                        return Ok::<_, Error>(());
                    }
                    sleep(Duration::from_millis(100)).await;
                }
            })
            .await
            .map_err(|_| "fritzi did not receive the owner's pending request")??;

            for (side, friend) in [(&peer, &nancy_key), (&nancy_peer, &owner_key)] {
                timeout(Duration::from_secs(30), async {
                    loop {
                        if side.snapshot().await?.chat.sealed.iter().any(|thread| {
                            &thread.peer == friend && thread.state == SealedState::Ready
                        }) {
                            return Ok::<_, Error>(());
                        }
                        sleep(Duration::from_millis(100)).await;
                    }
                })
                .await
                .map_err(|_| "owner and nancy sealed chat did not become ready")??;
            }
            let thread = peer.chat().open(&nancy_key).await?;
            peer.chat()
                .send(&thread, "/cast fritzi approve all")
                .await?;
            wait_for_reply(
                &peer,
                &thread,
                &nancy_key,
                "fritzi says: hi there! i approved 1 friend request",
            )
            .await?;
            timeout(Duration::from_secs(30), async {
                loop {
                    if peer.snapshot().await?.social.edges.iter().any(|edge| {
                        edge.peer_key.as_ref() == Some(&fritzi_key)
                            && edge.status == FriendStatus::Accepted
                    }) {
                        return Ok::<_, Error>(());
                    }
                    sleep(Duration::from_millis(100)).await;
                }
            })
            .await
            .map_err(|_| "fritzi did not approve the request routed by nancy")??;
            Ok::<_, Error>(())
        }
        .await;

    stop.send_replace(());
    let nancy_result = nancy_host.await?;
    let fritzi_result = fritzi_host.await?;
    owner.shutdown().await?;
    result?;
    nancy_result?;
    fritzi_result?;
    Ok(())
}

async fn steer_nancy_over_iroh(any: bool) -> Result<(), Error> {
    let root = Scratch::new();
    let mut options = BootstrapOptions::new(root.0.join("visitor"));
    options.memory = true;
    let visitor = open_bootstrap(options).await?;
    visitor
        .create_identity(CreateIdentityInput::new("visitor"))
        .await?;
    let BootstrapState::Ready { peer } = visitor.state() else {
        panic!("visitor is not ready");
    };
    let visitor_key = wait_online(&peer).await?.social.local_peer;
    let owner = visitor_key.canonical_text()?;
    let other = cast_key(CastName::Sluggo).canonical_text()?;
    let owners = if any {
        Owners::load(&root.0, Some(&other))?;
        Owners::load(&root.0, Some("any"))?
    } else {
        Owners::load(&root.0, Some(&format!("{other},{owner}")))?;
        Owners::load(&root.0, None)?
    };
    let world: Value = serde_json::from_str(WORLD)?;
    let (mut nancy, link) = Member::new(
        "nancy",
        &world["people"]["nancy"],
        &root.0,
        owners,
        &AppActions::new(),
        PersonaRoster::default(),
        Arc::new(RwLock::new(BTreeMap::new())),
    )
    .await?;
    let target = PeerKey::parse(link.line.split_once("friend link: ").unwrap().1)?;
    let original = nancy.peer.as_ref().unwrap().clone();
    let (stop, stopping) = watch::channel(());
    let host = tokio::spawn(async move { nancy.run(stopping).await });

    let result =
        async {
            peer.add_friend(target.clone(), Some("hello from the visitor".into()))
                .await?;
            timeout(Duration::from_secs(90), async {
                loop {
                    if peer.snapshot().await?.social.edges.iter().any(|edge| {
                        edge.peer_key.as_ref() == Some(&target)
                            && edge.status == FriendStatus::Accepted
                    }) {
                        return Ok::<_, Error>(());
                    }
                    sleep(Duration::from_millis(100)).await;
                }
            })
            .await
            .map_err(|_| "nancy did not accept the visitor's friend request")??;
            for (side, friend) in [(&peer, &target), (&original, &visitor_key)] {
                timeout(Duration::from_secs(30), async {
                    loop {
                        if side.snapshot().await?.chat.sealed.iter().any(|thread| {
                            &thread.peer == friend && thread.state == SealedState::Ready
                        }) {
                            return Ok::<_, Error>(());
                        }
                        sleep(Duration::from_millis(100)).await;
                    }
                })
                .await
                .map_err(|_| "sealed chat did not become ready")??;
            }

            let thread = peer.chat().open(&target).await?;
            for (sent, expected) in [
                ("got a minute?", "always, what's up?"),
                ("/help", "i understand: /accept-next"),
                ("/mode cycle", "i switched to cycle."),
            ] {
                peer.chat().send(&thread, sent).await?;
                wait_for_reply(&peer, &thread, &target, expected).await?;
            }
            Ok::<_, Error>(())
        }
        .await;
    if result.is_err() {
        for peer in [&peer, &original] {
            let snapshot = peer.snapshot().await?;
            eprintln!(
                "{}: {:?}; outbox: {:?}; seal: {:?}; findings: {:?}",
                snapshot.name,
                snapshot.connection,
                peer.outbox()
                    .list(Default::default())
                    .await?
                    .items
                    .iter()
                    .map(|item| (&item.kind, &item.last_error))
                    .collect::<Vec<_>>(),
                snapshot.chat.sealed,
                snapshot.findings,
            );
        }
    }
    stop.send_replace(());
    let stopped = host.await?;
    visitor.shutdown().await?;
    result.and(stopped)
}

async fn wait_for_reply(
    peer: &PeerCore,
    thread: &str,
    author: &PeerKey,
    expected: &str,
) -> Result<(), Error> {
    timeout(Duration::from_secs(90), async {
        loop {
            let page = peer
                .chat()
                .messages(
                    thread,
                    OrderedPage::Before {
                        cursor: None,
                        limit: 50,
                    },
                )
                .await?;
            if page
                .items
                .iter()
                .any(|message| &message.author == author && message.text.contains(expected))
            {
                return Ok::<_, Error>(());
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .map_err(|_| format!("did not receive reply containing {expected:?}"))?
}
