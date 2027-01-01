//! settling a claimed decision: claim first, run send effects outside any transaction, then apply
//! the delta and finalize with the reports. a send that fails is reported failed and still
//! finalizes; a claim left pending by a crash is finished by sending its effects again.

use async_trait::async_trait;

use super::super::{
    Decision, DecisionClaimState, Effect, EffectReceipt, EffectReport, EffectStatus, RecordId,
    SocialError, SocialServiceResult, SocialStore, SocialStoreError, SocialTransaction,
};

/// performs send effects. the host owns the transport; the engine only asks for the sends.
#[async_trait]
pub trait EffectExecutor: Send + Sync {
    /// one report per effect, in order. a failed send is a `Failed` report, never an error, and
    /// never undoes the decision it belongs to.
    async fn execute(&self, effects: &[Effect]) -> Vec<EffectReport>;
}

fn is_send(effect: &Effect) -> bool {
    effect.kind.get("type").and_then(|kind| kind.as_str()) == Some("send")
}

fn unavailable(operation: &str) -> SocialError {
    SocialStoreError::Unavailable {
        operation: operation.to_owned(),
    }
    .into()
}

/// only send effects can be executed and recovered, and only when the host gave an executor.
fn require_executor<'a>(
    effects: &[Effect],
    executor: Option<&'a dyn EffectExecutor>,
) -> Result<&'a dyn EffectExecutor, SocialError> {
    match executor {
        Some(executor) if effects.iter().all(is_send) => Ok(executor),
        _ => Err(unavailable(
            "only send effects can be executed and recovered",
        )),
    }
}

fn failed(effect: &Effect) -> EffectReport {
    EffectReport::Executed(EffectReceipt {
        effect_id: effect.id.clone(),
        status: EffectStatus::Failed,
    })
}

async fn finalize_sends(
    store: &dyn SocialStore,
    executor: &dyn EffectExecutor,
    claim_id: &RecordId,
    effects: &[Effect],
) -> Result<SocialServiceResult, SocialError> {
    let mut reports = executor.execute(effects).await;
    if reports.len() != effects.len() {
        reports = effects.iter().map(failed).collect();
    }
    let mut tx = store.begin().await?;
    match tx.apply_and_finalize(claim_id, reports).await {
        Ok(result) => {
            tx.commit().await?;
            Ok(result)
        }
        Err(error) => {
            tx.rollback().await;
            Err(error.into())
        }
    }
}

async fn finalize_without_effects(
    mut tx: Box<dyn SocialTransaction>,
    claim_id: &RecordId,
) -> Result<SocialServiceResult, SocialError> {
    match tx.apply_and_finalize(claim_id, Vec::new()).await {
        Ok(result) => {
            tx.commit().await?;
            Ok(result)
        }
        Err(error) => {
            tx.rollback().await;
            Err(error.into())
        }
    }
}

/// applies a decision that takes no claim (a drop caused by the stored state, like a block), so
/// the same request can be decided again when that state changes. owns `tx`.
pub(super) async fn settle_claimless(
    mut tx: Box<dyn SocialTransaction>,
    decision: Decision,
) -> Result<SocialServiceResult, SocialError> {
    if let Err(error) = tx.apply(decision.delta.clone()).await {
        tx.rollback().await;
        return Err(error.into());
    }
    tx.commit().await?;
    Ok(SocialServiceResult {
        decision,
        effect_reports: Vec::new(),
    })
}

/// settles a claim that already exists. a finalized claim returns its saved result; a pending
/// one is finished, sending its (idempotent) effects again first. owns `tx`.
pub(super) async fn settle_existing(
    store: &dyn SocialStore,
    executor: Option<&dyn EffectExecutor>,
    tx: Box<dyn SocialTransaction>,
    claim_id: &RecordId,
    existing: DecisionClaimState,
) -> Result<SocialServiceResult, SocialError> {
    match existing {
        DecisionClaimState::Finalized { result } => {
            tx.commit().await?;
            Ok(result)
        }
        DecisionClaimState::Pending { decision } if decision.effects.is_empty() => {
            finalize_without_effects(tx, claim_id).await
        }
        DecisionClaimState::Pending { decision } => {
            let executor = match require_executor(&decision.effects, executor) {
                Ok(executor) => executor,
                Err(error) => {
                    tx.rollback().await;
                    return Err(error);
                }
            };
            tx.commit().await?;
            finalize_sends(store, executor, claim_id, &decision.effects).await
        }
    }
}

/// claims a new decision first (first wins), then applies it. with send effects the claim is
/// committed pending, the sends run outside the transaction, and a second transaction applies
/// the delta and finalizes with the reports. owns `tx`.
pub(super) async fn settle_new(
    store: &dyn SocialStore,
    executor: Option<&dyn EffectExecutor>,
    mut tx: Box<dyn SocialTransaction>,
    decision: &Decision,
    claim_id: &RecordId,
) -> Result<SocialServiceResult, SocialError> {
    if decision.effects.is_empty() {
        if let Err(error) = tx.claim_first_wins(decision).await {
            tx.rollback().await;
            return Err(error.into());
        }
        return finalize_without_effects(tx, claim_id).await;
    }
    let executor = match require_executor(&decision.effects, executor) {
        Ok(executor) => executor,
        Err(error) => {
            tx.rollback().await;
            return Err(error);
        }
    };
    if let Err(error) = tx.claim_first_wins(decision).await {
        tx.rollback().await;
        return Err(error.into());
    }
    tx.commit().await?;
    finalize_sends(store, executor, claim_id, &decision.effects).await
}
