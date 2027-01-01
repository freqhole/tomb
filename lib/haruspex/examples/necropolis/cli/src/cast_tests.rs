use std::process::Command;

use haruspex::{
    friend::FriendStatus,
    peer::{
        admin::{AdminInviteOptions, AdminRequestDecision},
        PeerBridge, SealedState,
    },
    social::{FriendRequestStatus, OrderedPage},
    testing::peer::{cast_key, CastName},
};
use serde_json::json;

use crate::wall_tests::Scratch;

use super::*;

#[tokio::test]
async fn own_wall_bridge_attaches_after_bootstrap_and_dispatches_directly() -> Result<(), Error> {
    let root = Scratch::new();
    let mut visitor_options = BootstrapOptions::new(root.0.join("visitor"));
    visitor_options.memory = true;
    let visitor = open_peer(visitor_options, CreateIdentityInput::new("visitor")).await?;
    let visitor_snapshot = wait_online(&visitor).await?;
    let visitor_key = visitor_snapshot.social.local_peer;
    let visitor_text = visitor_key.canonical_text()?;
    let dir = root.0.join("own");
    let authority_dir = dir.join("authority");
    let mut options = BootstrapOptions::new(&dir);
    options.memory = true;
    // provision an authorized external viewer using the existing trusted host setup.
    let host = crate::wall::WallHost::prepare(&mut options, &authority_dir).await?;
    host.seed(
        &visitor_key,
        Some(&visitor_snapshot.device_key),
        Role::Viewer,
    )
    .await?;
    drop(host);
    let bridge = crate::wall::open_own_bridge(options, &authority_dir).await?;
    let direct = |body| json!({ "app": "necropolis", "body": body });
    assert!(bridge
        .call("local_app_call", direct(json!({"op": "view"})))
        .await
        .is_err());
    bridge
        .call("bootstrap_create_identity", json!({"name": "me"}))
        .await?;
    let snapshot = timeout(Duration::from_secs(10), async {
        loop {
            let snapshot = bridge.snapshot().await?;
            // one snapshot reads the registry before the attached hosts, so a mount that lands
            // between the two shows the host with no app yet: wait for the next one.
            let registered = snapshot["registeredApps"]
                .as_array()
                .is_some_and(|apps| !apps.is_empty());
            if snapshot["localAppHosts"] == json!(["necropolis"]) && registered {
                break Ok::<_, Error>(snapshot);
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await??;
    assert!(
        snapshot["registeredApps"]
            .as_array()
            .unwrap()
            .iter()
            .any(|app| app["app"] == "necropolis" && app["name"] == "necropolis"),
        "{}",
        snapshot["registeredApps"]
    );
    let own = &snapshot["key"];
    assert_eq!(
        bridge
            .call(
                "app_send",
                json!({"app":"necropolis","to":own,"body":{"op":"view"}})
            )
            .await?,
        "refused"
    );
    assert!(bridge
        .call(
            "local_app_call",
            json!({"app":"necropolis","body":{"op":"view"},"to":own}),
        )
        .await
        .is_err());
    let view = bridge
        .call(
            "local_app_call",
            direct(json!({"op":"view","username":"me"})),
        )
        .await?;
    assert_eq!(view["kind"], "snapshot");
    assert_eq!(view["name"], "me's wall");
    assert_eq!(view["canReset"], true);
    let updated = bridge
        .call(
            "local_app_call",
            direct(json!({
                "op": "reset", "generation": view["board"]["generation"], "image": "black",
            })),
        )
        .await?;
    assert_eq!(updated["board"]["generation"], 1);
    let admin = |request| json!({"resource":{"kind":"app","id":"necropolis"},"request":request});
    let members = bridge
        .call("admin", admin(json!({"kind":"list_members"})))
        .await?;
    let root_id = members
        .as_array()
        .unwrap()
        .iter()
        .find(|member| member["role"] == "root")
        .ok_or("own wall has no root")?["id"]
        .clone();
    let attempted = bridge
        .handle(json!({
            "method":"admin",
            "params":admin(json!({"kind":"remove","id":root_id})),
        }))
        .await;
    assert_eq!(attempted["error"]["code"], "root_protected");
    let own_key = PeerKey::parse(own.as_str().ok_or("own key is missing")?)?;
    visitor.add_friend(own_key.clone(), None).await?;
    let request_id = timeout(Duration::from_secs(30), async {
        loop {
            let snapshot = bridge.snapshot().await?;
            if let Some(request) = snapshot["pendingRequests"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|request| request["from"]["key"] == visitor_text)
            {
                return Ok::<_, Error>(request["id"].clone());
            }
            sleep(Duration::from_millis(40)).await;
        }
    })
    .await??;
    bridge
        .call(
            "respondToRequest",
            json!({"requestId":request_id,"action":"accept"}),
        )
        .await?;
    timeout(Duration::from_secs(30), async {
        loop {
            if visitor.snapshot().await?.social.edges.iter().any(|edge| {
                edge.peer_key.as_ref() == Some(&own_key) && edge.status == FriendStatus::Accepted
            }) {
                return Ok::<_, Error>(());
            }
            sleep(Duration::from_millis(40)).await;
        }
    })
    .await??;
    let visitor = PeerBridge::new(Arc::try_unwrap(visitor).map_err(|_| "visitor still shared")?);
    let (events, mut received) = mpsc::unbounded_channel();
    let forward = visitor
        .subscribe_events(move |event| {
            let _ = events.send(event);
        })?
        .on_drop();
    visitor
        .call("app_subscribe", json!({"app":"necropolis"}))
        .await?;
    assert_eq!(
        visitor
            .call(
                "app_send",
                json!({"app":"necropolis","to":own,"body":{"op":"view"}}),
            )
            .await?,
        "delivered"
    );
    let data = next_app_data(&mut received).await?;
    assert_eq!(data["from"], *own);
    assert_eq!(data["body"]["kind"], "snapshot");
    assert_eq!(data["body"]["board"], updated["board"]);
    assert_eq!(data["body"]["canReset"], false);
    drop(forward);
    visitor.shutdown().await?;
    bridge.shutdown().await?;
    assert!(bridge
        .call("local_app_call", direct(json!({"op": "view"})))
        .await
        .is_err());
    Ok(())
}

#[tokio::test]
async fn cast_wall_invite_from_owner_admits_a_non_owner_bridge_client() -> Result<(), Error> {
    let root = Scratch::new();
    let apps = CastApps::open(&root.0, None).await?;
    let wall_key = wait_online(&apps.wall_peer).await?.social.local_peer;
    let mut options = BootstrapOptions::new(&root.0);
    options.memory = true;
    let guest = open_peer(options, CreateIdentityInput::new("nancy")).await?;
    let guest_key = wait_online(&guest).await?.social.local_peer;
    let owner = cast_key(CastName::Nancy).clone();
    let owner_keys = Owners {
        keys: [owner.clone()].into(),
        any: true,
    };
    let peers = Arc::new(RwLock::new(BTreeMap::new()));
    let device_peers = Arc::new(RwLock::new(BTreeMap::new()));
    let routes = CommandRoutes {
        wall: Some(Arc::new(CastWallInvites {
            host: apps.wall.clone(),
            peer: apps.wall_peer.clone(),
            owners: owner_keys.clone(),
            cast: PersonaRoster::default(),
            root: root.0.clone(),
            peers: peers.clone(),
            device_peers: device_peers.clone(),
        })),
        peers,
        device_peers,
        ..Default::default()
    };
    let world: Value = serde_json::from_str(WORLD)?;
    let (mut nancy, _) = Member::new(
        "nancy",
        &world["people"]["nancy"],
        &root.0,
        owner_keys,
        &apps.app_actions,
        PersonaRoster::default(),
        routes,
    )
    .await?;
    let command = nancy.engine.as_ref().unwrap().command_handle();
    let guest_text = guest_key.canonical_text()?;
    let share = format!("/share-wall {guest_text}");
    let denied = command.run_command(guest_key.clone(), &share).await?;
    assert!(denied.contains("only a configured cast owner"));
    assert!(apps
        .wall_peer
        .admin(crate::wall::admin_resource())
        .await?
        .list_invites(false)
        .await?
        .is_empty());

    // this candidate establishes friendship explicitly; the invite itself never friends anyone.
    let authority = apps.wall_peer.clone();
    let allowed = tokio::sync::Mutex::new([guest_key.clone()].into());
    let accept =
        tokio::spawn(async move { crate::wall::accept_seeded_friends(&authority, &allowed).await });
    let connected = crate::wall::connect_cast_member(&guest, &apps.wall_peer).await;
    accept.abort();
    let _ = accept.await;
    connected?;
    let confirmation = command.run_command(owner, share).await?;
    let (_, payload) = confirmation
        .split_once('{')
        .ok_or("missing invite payload")?;
    let payload: Value = serde_json::from_str(&format!("{{{payload}"))?;
    assert_eq!(payload["nodeId"], wall_key.canonical_text()?);
    assert_eq!(payload["resourceId"], "necropolis");
    let service = apps.wall.clone().start_live(apps.wall_peer.clone())?;

    // the same request/event bridge a browser uses, but exercised headless over real iroh.
    let visitor = PeerBridge::new(Arc::try_unwrap(guest).map_err(|_| "guest still shared")?);
    assert!(visitor.snapshot().await?.get("localAppHosts").is_none());
    assert!(visitor
        .call(
            "local_app_call",
            json!({"app":"necropolis","body":{"op":"view"}}),
        )
        .await
        .is_err());
    assert_eq!(
        visitor.call("administeredResources", json!({})).await?,
        json!([])
    );
    let (events, mut received) = mpsc::unbounded_channel();
    let forward = visitor
        .subscribe_events(move |event| {
            let _ = events.send(event);
        })?
        .on_drop();
    visitor
        .call("app_subscribe", json!({"app":"necropolis"}))
        .await?;
    let view =
        json!({"app":"necropolis","to":payload["nodeId"],"body":{"op":"view","id":"guest-view"}});
    visitor.call("app_send", view.clone()).await?;
    assert!(timeout(Duration::from_millis(600), received.recv())
        .await
        .is_err());
    assert_eq!(visitor.call("invites_redeem", json!({
        "authority":payload["nodeId"],"resource":payload["resourceId"],"code":payload["code"],
    })).await?, json!({"status":"joined","role":"viewer"}));
    assert_eq!(visitor.call("app_send", view).await?, "delivered");
    let data = next_app_data(&mut received).await?;
    assert_eq!(data["from"], payload["nodeId"]);
    assert_eq!(data["body"]["kind"], "snapshot");
    assert_eq!(data["body"]["canReset"], false);
    assert_eq!(data["body"]["canPaint"], false);
    drop((forward, service));
    visitor.shutdown().await?;
    let (_stop, stopping) = watch::channel(());
    drop(_stop);
    nancy.run(stopping).await?;
    apps.wall_peer.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn owner_device_commands_link_list_and_remove_only_through_the_real_ceremony(
) -> Result<(), Error> {
    let root = Scratch::new();
    let apps = CastApps::open(&root.0, None).await?;
    let owner = cast_key(CastName::Nancy).clone();
    let owners = Owners {
        keys: [owner.clone()].into(),
        any: true,
    };
    let cast = PersonaRoster::default();
    let peers = Arc::new(RwLock::new(BTreeMap::new()));
    let device_peers = Arc::new(RwLock::new(BTreeMap::new()));
    let routes = CommandRoutes {
        wall: Some(Arc::new(CastWallInvites {
            host: apps.wall.clone(),
            peer: apps.wall_peer.clone(),
            owners: owners.clone(),
            cast: cast.clone(),
            root: root.0.clone(),
            peers: peers.clone(),
            device_peers: device_peers.clone(),
        })),
        peers,
        device_peers,
        ..Default::default()
    };
    let world: Value = serde_json::from_str(WORLD)?;
    let (mut member, _) = Member::new(
        "nancy",
        &world["people"]["nancy"],
        &root.0,
        owners,
        &apps.app_actions,
        cast,
        routes,
    )
    .await?;
    let peer = member
        .peer
        .as_ref()
        .ok_or("cast member has no peer")?
        .clone();
    let command = member
        .engine
        .as_ref()
        .ok_or("cast member has no persona engine")?
        .command_handle();

    let guest_options = BootstrapOptions::new(root.0.join("guest"));
    let guest = open_peer(guest_options, CreateIdentityInput::new("guest")).await?;
    let guest_key = wait_online(&guest).await?.social.local_peer;
    let denied = command.run_command(guest_key, "/devices nancy").await?;
    assert!(
        denied.contains("only a configured cast owner"),
        "unexpected non-owner reply: {denied}"
    );

    assert!(command
        .run_command(owner.clone(), "/devices")
        .await?
        .contains("use /devices <bot>"));
    assert!(command
        .run_command(owner.clone(), "/devices unknown")
        .await?
        .contains("unknown or offline bot"));
    assert!(command
        .run_command(owner.clone(), "/link-device nancy bad.label")
        .await?
        .contains("device label"));
    assert!(command
        .run_command(owner.clone(), "/remove-device nancy not-a-key")
        .await?
        .contains("listed device key"));

    let current_device = peer.snapshot().await?.device_key;
    let current_text = current_device.canonical_text()?;
    let linked = command
        .run_command(owner.clone(), "/link-device nancy phone")
        .await?;
    assert!(
        linked.contains("both devices confirmed the matching words"),
        "{linked}"
    );
    let listed = command.run_command(owner.clone(), "/devices nancy").await?;
    assert!(
        !listed.contains("phone"),
        "private device label leaked: {listed}"
    );
    let linked_key = listed
        .lines()
        .filter_map(|line| line.strip_prefix("active\t"))
        .map(PeerKey::parse)
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .find(|key| key != &current_device)
        .ok_or("the linked device was not listed")?;
    let linked_text = linked_key.canonical_text()?;
    assert!(listed.contains(&linked_text));

    let refused = command
        .run_command(
            owner.clone(),
            &format!("/remove-device nancy {current_text}"),
        )
        .await?;
    assert!(refused.contains("can't remove the device handling this command"));
    let removed = command
        .run_command(
            owner.clone(),
            &format!("/remove-device nancy {linked_text}"),
        )
        .await?;
    assert!(removed.contains("removed device"));
    let listed = command.run_command(owner.clone(), "/devices nancy").await?;
    assert!(listed.contains(&format!("removed\t{linked_text}")));
    let repeat = command
        .run_command(owner, &format!("/remove-device nancy {linked_text}"))
        .await?;
    assert!(repeat.contains("that device isn't active"));

    member
        .engine
        .take()
        .ok_or("cast member has no persona engine")?
        .close()
        .await?;
    peer.shutdown().await?;
    guest.shutdown().await?;
    Ok(())
}

async fn next_app_data(received: &mut mpsc::UnboundedReceiver<Value>) -> Result<Value, Error> {
    timeout(Duration::from_secs(10), async {
        while let Some(event) = received.recv().await {
            if event["type"] == "app.data" {
                return Ok(event["item"].clone());
            }
        }
        Err("bridge event stream closed".into())
    })
    .await?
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

#[test]
fn relay_disclosure_keeps_profile_fields_and_only_shares_the_hub_with_friends() {
    use haruspex::social::{evaluate_profile_disclosure, ProfileAudienceFacts};
    let mut options = BootstrapOptions::new(".");
    configure_relay(&mut options);
    let hub = ProfileField::Ext(crate::hub::DEFAULT_APP.into());
    let allowed = [ProfileField::Bio, hub.clone()];
    let policy = options.profile_disclosure.as_ref();
    let disclosed = |audience| {
        evaluate_profile_disclosure(
            policy,
            Some(&ProfileAudienceFacts {
                audiences: vec![audience],
                groups: vec!["record club".into()],
            }),
            Some(&allowed),
        )
        .unwrap()
        .fields
    };
    assert_eq!(
        disclosed(ProfileAudience::Friend),
        vec![ProfileField::Bio, hub]
    );
    assert_eq!(
        disclosed(ProfileAudience::Stranger),
        vec![ProfileField::Bio]
    );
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
        let apps = CastApps::open(&cast, None).await?;
        for (name, person) in people {
            let (mut member, Link { line, json }) = Member::new(
                name,
                person,
                &cast,
                Owners::default(),
                &apps.app_actions,
                PersonaRoster::default(),
                CommandRoutes::default(),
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
                    "necropolis".into(),
                    BTreeMap::from([("paint".into(), handler)]),
                )]);
                let bound = bind_actions(
                    &actions,
                    ActionContext {
                        member: name.clone(),
                        peer: original.clone(),
                    },
                );
                bound["necropolis"]["paint"](BTreeMap::new()).await?;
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
        let Link {
            line: wall_line,
            json,
        } = describe_link(APP, &wall)?;
        let manifest = cast_manifest(Vec::new(), json);
        let (name, rest) = wall_line.split_once("\tnode id: ").unwrap();
        assert_eq!(name, "necropolis");
        let (node, link) = rest.split_once("\tfriend link: ").unwrap();
        assert!(nodes.insert(node.to_owned()), "wall shares a cast node id");
        assert_eq!(PeerKey::parse(link)?, wall.social.local_peer);
        assert_eq!(manifest["apps"]["necropolis"]["link"], link);
        assert!(manifest["apps"].get("wall").is_none());
        assert!(cast.join("apps/wall/iroh-secret-key").is_file());
        assert!(!people.contains_key("necropolis"));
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

#[tokio::test(flavor = "multi_thread")]
#[ignore = "live iroh relay hub membership"]
async fn cast_members_and_wall_join_the_relay_hub_and_reopen() -> Result<(), Error> {
    let root = Scratch::new();
    let executable = std::env::current_exe()?
        .ancestors()
        .map(|dir| dir.join(format!("necropolis{}", std::env::consts::EXE_SUFFIX)))
        .find(|path| path.is_file())
        .ok_or("build the necropolis binary before this live test")?;
    let (_hub, invite) = spawn_hub(&root.0, &executable).await?;
    let apps = CastApps::open(&root.0, Some(&invite)).await?;
    let world: Value = serde_json::from_str(WORLD)?;
    let (mut nancy, _) = Member::new(
        "nancy",
        &world["people"]["nancy"],
        &root.0,
        Owners::default(),
        &apps.app_actions,
        PersonaRoster::default(),
        CommandRoutes {
            hub: Some(invite.clone()),
            ..Default::default()
        },
    )
    .await?;
    for peer in [&apps.wall_peer, nancy.peer.as_ref().unwrap()] {
        let snapshot = peer.snapshot().await?;
        assert!(!snapshot
            .social
            .edges
            .iter()
            .any(|edge| edge.peer_key.as_ref() == Some(&invite.key)));
        assert!(peer.apps().list().await?.iter().any(|app| {
            app.id == crate::hub::DEFAULT_APP
                && app
                    .relay
                    .as_ref()
                    .is_some_and(|relay| relay.provides && relay.key == invite.key)
        }));
    }
    nancy.control(Control::Pause).await?;
    nancy.control(Control::Resume).await?;
    assert!(nancy
        .peer
        .as_ref()
        .unwrap()
        .apps()
        .list()
        .await?
        .iter()
        .any(|app| {
            app.id == crate::hub::DEFAULT_APP
                && app
                    .relay
                    .as_ref()
                    .is_some_and(|relay| relay.provides && relay.key == invite.key)
        }));
    let (stop, stopping) = watch::channel(());
    stop.send_replace(());
    nancy.run(stopping).await?;
    apps.wall_peer.shutdown().await?;
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "live public iroh relays and the hello PWA Playwright install"]
async fn full_cast_with_hello_pwa() -> Result<(), Error> {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn")),
        )
        .try_init();
    let root = Scratch::new();
    let manifest = root.0.join("links.json");
    let (done, stopped) = oneshot::channel();
    let path = root.0.clone();
    let started = std::time::Instant::now();
    let mut host = tokio::spawn(async move {
        run_at(&["--owner".into(), "any".into()], &path, None, async {
            let _ = stopped.await;
            Ok(())
        })
        .await
    });
    let ready = tokio::select! {
        exited = &mut host => {
            exited??;
            return Err("cast stopped before becoming ready".into());
        }
        ready = timeout(Duration::from_secs(90), async {
            while !manifest.is_file() {
                sleep(Duration::from_millis(50)).await;
            }
        }) => ready,
    };
    let result = async {
        ready.map_err(|_| "cast did not publish a manifest")?;
        println!(
            "cast manifest ready in {:.2}s",
            started.elapsed().as_secs_f64()
        );
        let status = tokio::process::Command::new("node")
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../ts"))
            .args(["tests/example-smoke.mjs"])
            .arg(&manifest)
            .status()
            .await?;
        if !status.success() {
            return Err(format!("hello PWA cast smoke failed: {status}").into());
        }
        Ok(())
    }
    .await;
    let _ = done.send(());
    result.and(host.await?)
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
    let apps = CastApps::open(&root.0, None).await?;
    let wall_key = wait_online(&apps.wall_peer).await?.social.local_peer;
    let wall_text = wall_key.canonical_text()?;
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
    let routes = CommandRoutes::default();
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
    let nancy_command = nancy.engine.as_ref().unwrap().command_handle();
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

            let admin = apps.wall_peer.admin(crate::wall::admin_resource()).await?;
            let before = admin.list_members(Default::default()).await?;
            let codes = admin
                .generate_invites(
                    AdminInviteOptions {
                        role: Role::Viewer,
                        count: Some(1),
                        word_count: None,
                        expires_hours: Some(1),
                        uses: Some(1),
                        recipient: None,
                    },
                    None,
                )
                .await?;
            let code = codes.first().ok_or("missing unbound invite")?;
            let reply = nancy_command
                .run_command(
                    owner_key.clone(),
                    format!("/redeem-invite {wall_text} {APP} {code}"),
                )
                .await?;
            assert!(
                reply.ends_with("i joined the app.") && !reply.contains(code),
                "cast redemption failed"
            );
            assert_eq!(
                admin.list_members(Default::default()).await?.len(),
                before.len() + 1
            );
            assert!(admin.list_requests(false).await?.is_empty());
            assert!(!apps
                .wall_peer
                .snapshot()
                .await?
                .social
                .edges
                .iter()
                .any(|edge| edge.peer_key.as_ref() == Some(&nancy_key)));
            assert_eq!(
                apps.wall_peer
                    .for_app(APP)
                    .send(&nancy_key, json!("joined"))
                    .await,
                AppSend::Delivered
            );

            let authority = apps.wall_peer.clone();
            let allowed = tokio::sync::Mutex::new([fritzi_key.clone()].into());
            let accept = tokio::spawn(async move {
                crate::wall::accept_seeded_friends(&authority, &allowed).await
            });
            let connected = crate::wall::connect_cast_member(&fritzi_peer, &apps.wall_peer).await;
            accept.abort();
            let _ = accept.await;
            connected?;
            assert!(fritzi_peer.joined_apps().await?.is_empty());
            assert_eq!(
                apps.wall_peer
                    .for_app(APP)
                    .send(&fritzi_key, json!("before approval"))
                    .await,
                AppSend::Refused
            );
            peer.chat()
                .send(
                    &thread,
                    &format!("/cast fritzi ask-access {wall_text} {APP}"),
                )
                .await?;
            wait_for_reply(
                &peer,
                &thread,
                &nancy_key,
                "fritzi says: hi there! i asked for app access.",
            )
            .await?;
            let request = admin
                .list_requests(false)
                .await?
                .pop()
                .ok_or("missing app access request")?;
            assert_eq!(request.node_id, fritzi_key.canonical_text()?);
            assert!(fritzi_peer.joined_apps().await?.is_empty());
            admin
                .decide_request(
                    &request.id,
                    AdminRequestDecision::Accept {
                        role: Role::Member,
                        expires_at: None,
                    },
                    None,
                )
                .await?;
            assert_eq!(
                apps.wall_peer
                    .for_app(APP)
                    .send(&fritzi_key, json!("after approval"))
                    .await,
                AppSend::Delivered
            );
            Ok::<_, Error>(())
        }
        .await;

    stop.send_replace(());
    let nancy_result = nancy_host.await?;
    let fritzi_result = fritzi_host.await?;
    owner.shutdown().await?;
    apps.wall_peer.shutdown().await?;
    result?;
    nancy_result?;
    fritzi_result?;
    Ok(())
}

#[tokio::test]
async fn real_iroh_yard_bots_ask_and_the_owner_approves_all() -> Result<(), Error> {
    let root = Scratch::new();
    let apps = CastApps::open(&root.0, None).await?;
    let wall_text = wait_online(&apps.wall_peer)
        .await?
        .social
        .local_peer
        .canonical_text()?;
    let owner = cast_key(CastName::Oona).clone();
    let owners = Owners::load(&root.0, Some(&owner.canonical_text()?))?;
    let world: Value = serde_json::from_str(WORLD)?;
    let cast = PersonaRoster::default();
    let peers = Arc::new(RwLock::new(BTreeMap::new()));
    let device_peers = Arc::new(RwLock::new(BTreeMap::new()));
    let routes = CommandRoutes {
        wall: Some(Arc::new(CastWallInvites {
            host: apps.wall.clone(),
            peer: apps.wall_peer.clone(),
            owners: owners.clone(),
            cast: cast.clone(),
            root: root.0.clone(),
            peers: peers.clone(),
            device_peers: device_peers.clone(),
        })),
        peers,
        device_peers,
        ..Default::default()
    };
    let (stop, _) = watch::channel(());
    let mut hosts = JoinSet::new();
    let mut bots = BTreeMap::new();
    for name in ["nancy", "yard-01", "yard-02", "yard-03"] {
        let (mut member, _) = Member::new(
            name,
            &world["people"][name],
            &root.0,
            owners.clone(),
            &apps.app_actions,
            cast.clone(),
            routes.clone(),
        )
        .await?;
        let peer = member
            .peer
            .as_ref()
            .ok_or("cast member has no peer")?
            .clone();
        let command = member.engine.as_ref().unwrap().command_handle();
        bots.insert(name, (peer, command));
        let stopping = stop.subscribe();
        hosts.spawn(async move { member.run(stopping).await });
    }
    let yard = ["yard-01", "yard-02", "yard-03"];
    let result = async {
        let mut keys = HashSet::new();
        for name in yard {
            keys.insert(bots[name].0.snapshot().await?.social.local_peer);
        }
        let authority = apps.wall_peer.clone();
        let allowed = tokio::sync::Mutex::new(keys);
        let accept =
            tokio::spawn(
                async move { crate::wall::accept_seeded_friends(&authority, &allowed).await },
            );
        for name in yard {
            crate::wall::connect_cast_member(&bots[name].0, &apps.wall_peer).await?;
        }
        accept.abort();
        let _ = accept.await;
        let run = |name: &str, text: String| {
            let command = bots[name].1.clone();
            let owner = owner.clone();
            async move { command.run_command(owner, text).await }
        };
        for name in yard {
            let reply = run(name, format!("/ask-access {wall_text} {APP}")).await?;
            assert!(
                reply.ends_with("i asked for app access."),
                "{name}: {reply}"
            );
        }
        let admin = apps.wall_peer.admin(crate::wall::admin_resource()).await?;
        assert_eq!(admin.list_requests(false).await?.len(), yard.len());
        for (text, expected) in [
            (
                "/deny-access necropolis yard-03",
                "i denied 1 access request.",
            ),
            (
                "/approve-access necropolis all",
                "i approved 2 access requests.",
            ),
            (
                "/approve-access necropolis all",
                "i don't have a matching access request.",
            ),
        ] {
            let reply = run("nancy", text.into()).await?;
            assert!(reply.ends_with(expected), "{text}: {reply}");
        }
        for name in ["yard-01", "yard-02"] {
            timeout(Duration::from_secs(30), async {
                while bots[name].0.joined_apps().await?.is_empty() {
                    sleep(Duration::from_millis(100)).await;
                }
                Ok::<_, Error>(())
            })
            .await
            .map_err(|_| format!("{name} did not join the wall"))??;
            let state = run(name, "/state".into()).await?;
            assert!(
                state.ends_with("joined apps necropolis."),
                "{name}: {state}"
            );
        }
        assert!(bots["yard-03"].0.joined_apps().await?.is_empty());

        let invite = run("nancy", format!("/invite-link {APP}")).await?;
        let redeem = invite
            .split_once("send this to a bot: ")
            .ok_or_else(|| format!("no invite: {invite}"))?
            .1;
        let joined = run("yard-03", redeem.into()).await?;
        assert!(joined.ends_with("i joined the app."), "{joined}");
        let removed = run("nancy", format!("/remove-member {APP} yard-03")).await?;
        assert!(
            removed.ends_with("i removed yard-03 from necropolis."),
            "{removed}"
        );
        let left = run("yard-01", format!("/leave-app {wall_text} {APP}")).await?;
        assert!(left.ends_with("i left necropolis."), "{left}");
        Ok::<_, Error>(())
    }
    .await;

    stop.send_replace(());
    while let Some(stopped) = hosts.join_next().await {
        stopped??;
    }
    apps.wall_peer.shutdown().await?;
    result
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
        CommandRoutes::default(),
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
