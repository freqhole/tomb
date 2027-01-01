use std::{
    collections::BTreeMap,
    future::poll_fn,
    io,
    sync::{Arc, Mutex},
    task::Poll,
};

use serde::Serialize;
use serde_json::Value;

use super::{
    cast_key,
    loopback::{within_wall_time, SETTLE_LIMIT},
    CastName, Fields, LoopbackNetwork, ManualClock, Scenario, ScenarioPeer, ScenarioStep,
};

/// the host-built world; the runner does not interpret declared peer setup.
pub struct ScenarioEnv<P> {
    peers: BTreeMap<CastName, Arc<P>>,
    pub clock: ManualClock,
    pub network: LoopbackNetwork,
}

impl<P: ScenarioPeer> ScenarioEnv<P> {
    pub fn new(
        peers: impl IntoIterator<Item = P>,
        clock: ManualClock,
        network: LoopbackNetwork,
    ) -> Self {
        Self {
            peers: peers
                .into_iter()
                .map(|peer| (peer.name(), Arc::new(peer)))
                .collect(),
            clock,
            network,
        }
    }

    pub fn peer(&self, name: CastName) -> Result<&P, ScenarioError> {
        self.peers
            .get(&name)
            .map(Arc::as_ref)
            .ok_or(ScenarioError::MissingPeer(name.as_str()))
    }

    pub fn shared_peer(&self, name: CastName) -> Result<Arc<P>, ScenarioError> {
        self.peers
            .get(&name)
            .cloned()
            .ok_or(ScenarioError::MissingPeer(name.as_str()))
    }

    /// lets handlers and peers finish; fails after `SETTLE_LIMIT` of wall time, naming the peers
    /// not yet idle and the handler tasks still running.
    pub async fn settle(&self) -> Result<(), ScenarioError> {
        let busy = Mutex::new(Vec::new());
        within_wall_time(SETTLE_LIMIT, self.settle_unbounded(&busy))
            .await
            .unwrap_or_else(|| {
                Err(ScenarioError::SettleTimeout {
                    step: None,
                    peers: busy.into_inner().unwrap(),
                    handlers: self.network.pending_tasks(),
                })
            })
    }

    async fn settle_unbounded(&self, busy: &Mutex<Vec<&'static str>>) -> Result<(), ScenarioError> {
        self.network.settle_tasks().await?;
        for _ in 0..3 {
            let mut waiting: Vec<_> = self
                .peers
                .iter()
                .map(|(name, peer)| (name.as_str(), peer.idle()))
                .collect();
            let mut failure = None;
            poll_fn(|cx| {
                waiting.retain_mut(|(_, idle)| match idle.as_mut().poll(cx) {
                    Poll::Pending => true,
                    Poll::Ready(result) => {
                        if let Err(error) = result {
                            failure.get_or_insert(error);
                        }
                        false
                    }
                });
                *busy.lock().unwrap() = waiting.iter().map(|(name, _)| *name).collect();
                if waiting.is_empty() {
                    Poll::Ready(())
                } else {
                    Poll::Pending
                }
            })
            .await;
            if let Some(error) = failure {
                return Err(ScenarioError::Adapter(error));
            }
            self.network.settle_tasks().await?;
        }
        Ok(())
    }
}

/// an infrastructure failure, as distinct from a failed command or expectation.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum ScenarioError {
    #[error("no scenario adapter for {0}")]
    MissingPeer(&'static str),
    #[error("scenario adapter failed: {0}")]
    Adapter(String),
    #[error("scenario network failed: {0}")]
    Network(#[from] io::Error),
    #[error("cannot advance scenario clock: {0}")]
    Clock(&'static str),
    #[error("cannot serialize scenario view: {0}")]
    Json(#[from] serde_json::Error),
    #[error(
        "settle exceeded {SETTLE_LIMIT:?} at step {}; peers not idle: {peers:?}; \
         {handlers} loopback handler tasks unfinished",
        step.map_or("-".to_string(), |step| step.to_string())
    )]
    SettleTimeout {
        step: Option<usize>,
        peers: Vec<&'static str>,
        handlers: usize,
    },
}

impl ScenarioError {
    fn at(self, index: usize) -> Self {
        match self {
            Self::SettleTimeout {
                peers, handlers, ..
            } => Self::SettleTimeout {
                step: Some(index),
                peers,
                handlers,
            },
            other => other,
        }
    }
}

/// a failed expectation carries the expected and actual snapshots as compact JSON text.
#[derive(Debug, Serialize)]
#[non_exhaustive]
pub struct ScenarioStepResult {
    pub index: usize,
    pub step: ScenarioStep,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual: Option<String>,
}

#[derive(Debug, Serialize)]
#[non_exhaustive]
pub struct ScenarioReport {
    pub name: String,
    pub ok: bool,
    pub steps: Vec<ScenarioStepResult>,
}

/// a scenario cursor; taking `&mut self` prevents overlapping steps and resets.
pub struct ScenarioStepper<'a, P> {
    scenario: &'a Scenario,
    env: &'a ScenarioEnv<P>,
    index: usize,
}

impl<'a, P: ScenarioPeer> ScenarioStepper<'a, P> {
    pub fn new(scenario: &'a Scenario, env: &'a ScenarioEnv<P>) -> Self {
        Self {
            scenario,
            env,
            index: 0,
        }
    }

    pub fn index(&self) -> usize {
        self.index
    }

    pub fn done(&self) -> bool {
        self.index >= self.scenario.steps.len()
    }

    /// rewinds only the cursor; build a fresh environment to replay side effects.
    pub fn reset(&mut self) {
        self.index = 0;
    }

    pub async fn next(&mut self) -> Result<Option<ScenarioStepResult>, ScenarioError> {
        let Some(step) = self.scenario.steps.get(self.index) else {
            return Ok(None);
        };
        let mut result = ScenarioStepResult {
            index: self.index,
            step: step.clone(),
            ok: true,
            message: None,
            expected: None,
            actual: None,
        };
        let env = self.env;
        match step {
            ScenarioStep::Do {
                peer,
                command,
                args,
            } => {
                let empty = Fields::new();
                result.message = env
                    .peer(*peer)?
                    .run(command, args.as_ref().unwrap_or(&empty))
                    .await
                    .err();
            }
            ScenarioStep::Expect { peer, expect } => {
                let view = env
                    .peer(*peer)?
                    .view()
                    .await
                    .map_err(ScenarioError::Adapter)?;
                let actual = serde_json::to_value(&view)?;
                if !object_matches(expect, &actual) {
                    let expected = serde_json::to_string(expect)?;
                    let actual = serde_json::to_string(&view)?;
                    result.message = Some(format!("expected {expected} but got {actual}"));
                    result.expected = Some(expected);
                    result.actual = Some(actual);
                }
            }
            ScenarioStep::Settle { .. } => env.settle().await.map_err(|e| e.at(self.index))?,
            ScenarioStep::Advance { advance } => {
                env.network.settle().await?;
                env.clock
                    .advance(advance.millis())
                    .map_err(ScenarioError::Clock)?;
                env.settle().await.map_err(|e| e.at(self.index))?;
            }
            ScenarioStep::Offline { offline } => env.network.set_online(cast_key(*offline), false),
            ScenarioStep::Online { online } => env.network.set_online(cast_key(*online), true),
            ScenarioStep::Restart { restart } => {
                env.peer(*restart)?
                    .restart()
                    .await
                    .map_err(ScenarioError::Adapter)?;
            }
        }
        result.ok = result.message.is_none();
        self.index += 1;
        Ok(Some(result))
    }
}

/// runs every step even after failed assertions or commands; infrastructure errors stop the run.
pub async fn run_scenario<P: ScenarioPeer>(
    scenario: &Scenario,
    env: &ScenarioEnv<P>,
) -> Result<ScenarioReport, ScenarioError> {
    let mut stepper = ScenarioStepper::new(scenario, env);
    let mut steps = Vec::with_capacity(scenario.steps.len());
    while let Some(result) = stepper.next().await? {
        steps.push(result);
    }
    Ok(ScenarioReport {
        name: scenario.name.clone(),
        ok: steps.iter().all(|step| step.ok),
        steps,
    })
}

pub(super) fn object_matches(expected: &Fields, actual: &Value) -> bool {
    match actual {
        Value::Array(values) => {
            expected.len() == 1
                && expected.get("$length").and_then(Value::as_f64) == Some(values.len() as f64)
        }
        Value::Object(actual) => expected
            .iter()
            .all(|(key, value)| actual.get(key).is_some_and(|actual| matches(value, actual))),
        Value::Number(actual) if expected.len() == 1 => expected
            .get("$atLeast")
            .and_then(Value::as_f64)
            .zip(actual.as_f64())
            .is_some_and(|(minimum, actual)| actual >= minimum),
        _ => false,
    }
}

pub(super) fn matches(expected: &Value, actual: &Value) -> bool {
    match expected {
        Value::Array(expected) => actual.as_array().is_some_and(|actual| {
            expected
                .iter()
                .all(|item| actual.iter().any(|value| matches(item, value)))
        }),
        Value::Object(expected) => object_matches(expected, actual),
        Value::Number(expected) => expected.as_f64() == actual.as_f64(),
        _ => expected == actual,
    }
}
