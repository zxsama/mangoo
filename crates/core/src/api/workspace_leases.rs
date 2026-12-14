use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use uuid::Uuid;

use super::{routes::CoreError, AppState};
use crate::host_registry::HostRegistry;
use crate::workspace_leases::{Lease, LeaseFence, ReleaseStatus, WindowOutcome};

pub(super) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/host/workspace-leases/open", post(open))
        .route("/api/host/workspace-leases/renew", post(renew))
        .route("/api/host/workspace-leases/release", post(release))
        .route("/api/host/workspace-leases/pending", get(pending))
        .route("/api/host/workspace-leases/:plugin_id", get(status))
}

fn error(source: anyhow::Error) -> CoreError {
    let code = source.to_string();
    let status = match code.as_str() {
        "desktop_control_required" | "workspace_disabled" => StatusCode::FORBIDDEN,
        "workspace_lease_stale" | "workspace_release_pending" => StatusCode::CONFLICT,
        "workspace_invalid_receipt" => StatusCode::BAD_REQUEST,
        _ => return CoreError::from(source),
    };
    CoreError::coded(status, &code, code.clone())
}

fn registry(state: &AppState) -> Result<&HostRegistry, CoreError> {
    state
        .library_manager
        .as_ref()
        .map(|manager| manager.host_registry().as_ref())
        .ok_or_else(|| error(anyhow::anyhow!("workspace_disabled")))
}

fn private_registry<'a>(
    state: &'a AppState,
    headers: &HeaderMap,
) -> Result<(&'a HostRegistry, Uuid), CoreError> {
    let registry = registry(state)?;
    let token = headers
        .get("x-mangoo-desktop-control")
        .and_then(|s| s.to_str().ok());
    Ok((registry, registry.workspace.owner(token).map_err(error)?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Open {
    plugin_id: String,
    request_id: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Release {
    session_id: Uuid,
    boot_id: Uuid,
    lifecycle_epoch: i64,
    outcomes: Vec<WindowOutcome>,
}

async fn open(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Open>,
) -> Result<Json<Lease>, CoreError> {
    let (registry, owner) = private_registry(&state, &headers)?;
    registry
        .open_workspace(owner, &body.plugin_id, body.request_id)
        .map(Json)
        .map_err(error)
}
async fn renew(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<LeaseFence>,
) -> Result<Json<Lease>, CoreError> {
    let (registry, owner) = private_registry(&state, &headers)?;
    registry
        .renew_workspace(owner, body)
        .map(Json)
        .map_err(error)
}
async fn release(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Release>,
) -> Result<Json<ReleaseStatus>, CoreError> {
    let (registry, owner) = private_registry(&state, &headers)?;
    let fence = LeaseFence {
        session_id: body.session_id,
        boot_id: body.boot_id,
        lifecycle_epoch: body.lifecycle_epoch,
    };
    registry
        .release_workspace(owner, fence, &body.outcomes)
        .map(Json)
        .map_err(error)
}
async fn pending(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, CoreError> {
    let (registry, owner) = private_registry(&state, &headers)?;
    let sessions = registry.pending_workspaces(owner).map_err(error)?;
    Ok(Json(serde_json::json!({"sessions": sessions})))
}
async fn status(
    State(state): State<AppState>,
    Path(plugin_id): Path<String>,
) -> Result<Json<ReleaseStatus>, CoreError> {
    registry(&state)?
        .workspace_release_status(&plugin_id)
        .map(Json)
        .map_err(error)
}
