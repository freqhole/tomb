//! the [`KnockApi`] handlers: typed commands and their JSON wrappers.

use super::{
    AcceptKnockRequest, CreateKnockRequest, DeleteKnockRequest, GetKnockRequest, KnockApi,
    KnockBody, KnockRequest, KnockStatus, KnockStatusResponse, KnocksRejectAllResponse, ListBody,
    NodeBody, ProcessKnockRequest, RejectKnockRequest,
};
use crate::account::AccountManagementError;
use crate::api::support::caller::Caller;
use crate::api::support::helpers::{decode, decode_or_default, to_value, JsonResponse};
use crate::api::support::response::{ApiResponse, Respond};
use crate::knock::{AcceptKnock, KnockManagementError, KnockStore, ManagedKnockStore};
use serde_json::Value;
use time::OffsetDateTime;
use uuid::Uuid;

fn now() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}

fn knock_id(id: &str) -> Result<Uuid, KnockManagementError> {
    Uuid::parse_str(id).map_err(|_| KnockManagementError::NotFound)
}

impl<K: ManagedKnockStore + KnockStore + ?Sized> KnockApi<'_, K> {
    /// a knock from a peer; a node that already knocked gets its knock back.
    pub async fn create(
        &self,
        node_id: &str,
        request: CreateKnockRequest,
    ) -> ApiResponse<KnockRequest> {
        match self
            .knocks
            .submit_with_retry(
                node_id,
                &request.username,
                &request.message,
                now(),
                self.retry_after_seconds,
            )
            .await
        {
            Ok((record, false)) => ApiResponse::success("existing knock request", record.into()),
            Ok((record, true)) => {
                let knock = KnockRequest::from(record);
                self.events.created(&knock);
                ApiResponse::success("knock request created", knock)
            }
            Err(error) => Err::<KnockRequest, _>(error).respond(""),
        }
    }

    /// the status of the knock a node made (pending when it made none).
    pub async fn status(&self, node_id: &str) -> ApiResponse<KnockStatusResponse> {
        let status = self.knocks.status_for_node(node_id).await;
        match status {
            Ok(Some(status)) => {
                let status = KnockStatus::from(status);
                ApiResponse::success(
                    "knock status found",
                    KnockStatusResponse {
                        status,
                        processed: status != KnockStatus::Pending,
                    },
                )
            }
            Ok(None) => ApiResponse::success(
                "no knock found",
                KnockStatusResponse {
                    status: KnockStatus::Pending,
                    processed: false,
                },
            ),
            Err(error) => Err::<KnockStatusResponse, _>(error).respond(""),
        }
    }

    /// pending knocks, or all of them, flagged when from a deleted device.
    pub async fn list(&self, include_all: bool) -> ApiResponse<Vec<KnockRequest>> {
        self.knocks
            .list(include_all)
            .await
            .map(|listed| {
                listed
                    .into_iter()
                    .map(|knock| KnockRequest {
                        from_deleted_peer: Some(knock.from_deleted_peer),
                        deleted_user_username: knock.deleted_account_username,
                        ..KnockRequest::from(knock.record)
                    })
                    .collect()
            })
            .respond("knock list retrieved")
    }

    pub async fn get(&self, id: &str) -> ApiResponse<KnockRequest> {
        let found = match knock_id(id) {
            Ok(id) => self
                .knocks
                .get_knock(id)
                .await
                .map_err(KnockManagementError::from),
            Err(error) => Err(error),
        };
        found
            .and_then(|record| record.ok_or(KnockManagementError::NotFound))
            .map(KnockRequest::from)
            .respond("knock found")
    }

    /// accept a pending knock: create or link the account and the device.
    pub async fn accept(
        &self,
        id: &str,
        request: ProcessKnockRequest,
        admin: &str,
    ) -> ApiResponse<KnockRequest> {
        let prepared = knock_id(id).and_then(|id| {
            let link_account = request
                .user_id
                .as_deref()
                .map(|user_id| {
                    Uuid::parse_str(user_id).map_err(|_| {
                        KnockManagementError::Account(AccountManagementError::NotFound)
                    })
                })
                .transpose()?;
            Ok((id, link_account))
        });
        let accepted = match prepared {
            Ok((id, link_account)) => {
                self.knocks
                    .accept(
                        id,
                        &AcceptKnock {
                            link_account,
                            username: request.username,
                            role: request.role.parse().unwrap_or(self.default_role),
                        },
                        admin,
                        now(),
                    )
                    .await
            }
            Err(error) => Err(error),
        };
        accepted
            .map(|accepted| KnockRequest::from(accepted.record))
            .inspect(|knock| self.events.accepted(knock))
            .respond("knock accepted")
    }

    pub async fn reject(&self, id: &str, admin: &str) -> ApiResponse<KnockRequest> {
        let rejected = match knock_id(id) {
            Ok(id) => self.knocks.reject(id, admin, now()).await,
            Err(error) => Err(error),
        };
        rejected.map(KnockRequest::from).respond("knock rejected")
    }

    /// delete a knock, which lets its node knock again.
    pub async fn delete(&self, id: &str) -> ApiResponse<()> {
        let deleted = match knock_id(id) {
            Ok(id) => self.knocks.delete(id).await,
            Err(error) => Err(error),
        };
        deleted.respond("knock deleted")
    }

    /// reject every pending knock.
    pub async fn reject_all(&self, admin: &str) -> ApiResponse<KnocksRejectAllResponse> {
        self.knocks
            .reject_all(admin, now())
            .await
            .map(|rejected| KnocksRejectAllResponse {
                rejected: rejected as u32,
            })
            .respond_with(|all| format!("rejected {} knocks", all.rejected))
    }

    pub async fn create_json(&self, body: Value) -> JsonResponse {
        let request: KnockBody = match decode(body) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let create = CreateKnockRequest {
            username: request.username,
            message: request.message.unwrap_or_default(),
        };
        to_value(self.create(&request.node_id, create).await)
    }

    pub async fn status_json(&self, body: Value) -> JsonResponse {
        match decode::<NodeBody>(body) {
            Ok(request) => to_value(self.status(&request.node_id).await),
            Err(refused) => refused,
        }
    }

    pub async fn list_json(&self, body: Value, include_all: bool) -> JsonResponse {
        let request: ListBody = decode_or_default(body).unwrap_or_default();
        to_value(
            self.list(include_all || request.include_all.unwrap_or(false))
                .await,
        )
    }

    pub async fn get_json(&self, body: Value) -> JsonResponse {
        match decode::<GetKnockRequest>(body) {
            Ok(request) => to_value(self.get(&request.id).await),
            Err(refused) => refused,
        }
    }

    pub async fn accept_json(&self, caller: &Caller, body: Value) -> JsonResponse {
        let request: AcceptKnockRequest = match decode(body) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let process = ProcessKnockRequest {
            username: request.username,
            role: request
                .role
                .unwrap_or_else(|| self.default_role.to_string()),
            user_id: request.user_id,
        };
        to_value(self.accept(&request.id, process, &caller.user_id).await)
    }

    pub async fn reject_json(&self, caller: &Caller, body: Value) -> JsonResponse {
        match decode::<RejectKnockRequest>(body) {
            Ok(request) => to_value(self.reject(&request.id, &caller.user_id).await),
            Err(refused) => refused,
        }
    }

    pub async fn delete_json(&self, body: Value) -> JsonResponse {
        match decode::<DeleteKnockRequest>(body) {
            Ok(request) => to_value(self.delete(&request.id).await),
            Err(refused) => refused,
        }
    }
}
