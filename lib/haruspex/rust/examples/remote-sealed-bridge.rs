use std::{
    io::{self, Write},
    sync::Arc,
};

use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use haruspex::testing::peer::{
    build_peer_world, build_sealed_peer_world, parse_scenario, CastName, CoreScenarioPeer, Fields,
    ScenarioEnv, ScenarioPeer,
};
use serde::Deserialize;
use serde_json::Value;

const TOKEN: &str = "remote-sealed-bridge-test";

#[derive(Clone)]
struct Served {
    peer: Arc<CoreScenarioPeer>,
    world: Arc<ScenarioEnv<CoreScenarioPeer>>,
}

#[derive(Deserialize)]
struct ScenarioCommand {
    command: String,
    #[serde(default)]
    args: Fields,
}

#[derive(Deserialize)]
struct Auth {
    token: String,
}

async fn call(State(served): State<Served>, Query(auth): Query<Auth>, body: String) -> Response {
    if auth.token != TOKEN {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let request = serde_json::from_str(&body).unwrap_or(Value::Null);
    match served.peer.bridge(request).await {
        Ok(reply) => match served.world.settle().await {
            Ok(()) => Json(reply).into_response(),
            Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response(),
        },
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error).into_response(),
    }
}

async fn scenario(
    State(served): State<Served>,
    Query(auth): Query<Auth>,
    Json(input): Json<ScenarioCommand>,
) -> Response {
    if auth.token != TOKEN {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let result = async {
        if input.command != "view" {
            served
                .peer
                .run(&input.command, &input.args)
                .await
                .map_err(io::Error::other)?;
        }
        served.world.settle().await.map_err(io::Error::other)?;
        served.peer.view().await.map_err(io::Error::other)
    }
    .await;
    match result {
        Ok(view) => Json(view).into_response(),
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response(),
    }
}

async fn start(
    peer: Arc<CoreScenarioPeer>,
    world: Arc<ScenarioEnv<CoreScenarioPeer>>,
) -> io::Result<String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let app = Router::new()
        .route("/call", post(call))
        .route("/scenario", post(scenario))
        .with_state(Served { peer, world });
    tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, app).await {
            eprintln!("bridge server stopped: {error}");
        }
    });
    Ok(format!("http://{address}"))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let resource_admission = std::env::args().nth(1).as_deref() == Some("resource-admission");
    let scenario = parse_scenario(if resource_admission {
        include_str!("../fixtures/scenarios/access/resource-admission.json")
    } else {
        r#"{"name":"remote-sealed-bridge","cast":["nancy","sluggo"],"steps":[]}"#
    })?;
    let world = Arc::new(
        if resource_admission {
            build_peer_world(&scenario).await
        } else {
            build_sealed_peer_world(&scenario).await
        }
        .map_err(io::Error::other)?,
    );
    let nancy = start(world.shared_peer(CastName::Nancy)?, world.clone()).await?;
    let sluggo = start(world.shared_peer(CastName::Sluggo)?, world.clone()).await?;
    let butch = if resource_admission {
        Some(start(world.shared_peer(CastName::Butch)?, world.clone()).await?)
    } else {
        None
    };
    println!(
        "{}",
        serde_json::json!({ "nancy": nancy, "sluggo": sluggo, "butch": butch, "token": TOKEN })
    );
    io::stdout().flush()?;
    std::future::pending::<()>().await;
    Ok(())
}
