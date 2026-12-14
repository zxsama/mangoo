//! Host-owned Desktop resource leases. SQLite serializes admission with plugin
//! lifecycle writes. Only this Core boot has a monotonic deadline for a lease;
//! an expired or previous-boot lease can only be settled by its recorded owner.
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::host_registry::HostRegistry;

pub const PLUGIN_ID: &str = "com.mangoo.infinite-desktop";
const TTL: Duration = Duration::from_secs(3);

pub struct WorkspaceControl {
    pub(crate) boot_id: Uuid,
    owner_id: Option<Uuid>,
    token: Option<String>,
    helper_ready: bool,
    verified_manifest: AtomicBool,
    active: Mutex<Option<(Uuid, Instant)>>,
}

impl WorkspaceControl {
    pub fn from_environment() -> Self {
        Self {
            boot_id: Uuid::now_v7(),
            owner_id: std::env::var("MANGOO_DESKTOP_OWNER_ID")
                .ok()
                .and_then(|s| s.parse().ok()),
            token: std::env::var("MANGOO_DESKTOP_CONTROL_TOKEN")
                .ok()
                .filter(|s| s.len() >= 32),
            helper_ready: cfg!(all(windows, target_arch = "x86_64"))
                && std::env::var("MANGOO_DESKTOP_HELPER_READY").as_deref() == Ok("1"),
            verified_manifest: AtomicBool::new(false),
            active: Mutex::new(None),
        }
    }

    pub fn set_verified(&self, verified: bool) -> bool {
        self.verified_manifest.swap(verified, Ordering::AcqRel)
    }

    pub fn available(&self) -> bool {
        self.helper_ready
            && self.token.is_some()
            && self.owner_id.is_some()
            && self.verified_manifest.load(Ordering::Acquire)
    }

    pub fn owner(&self, token: Option<&str>) -> Result<Uuid> {
        match (self.owner_id, self.token.as_deref(), token) {
            (Some(id), Some(expected), Some(actual)) if expected == actual => Ok(id),
            _ => bail!("desktop_control_required"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseFence {
    pub session_id: Uuid,
    pub boot_id: Uuid,
    pub lifecycle_epoch: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Lease {
    #[serde(flatten)]
    pub fence: LeaseFence,
    ttl_ms: u64,
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum WindowStatus {
    Restored,
    Exited,
    LeftInWindows,
    PositionUnconfirmed,
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WindowOutcome {
    pub object_id: String,
    pub status: WindowStatus,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseReceipt {
    session_id: String,
    released_at: i64,
    outcomes: Vec<WindowOutcome>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseStatus {
    pub pending_count: i64,
    last_release: Option<ReleaseReceipt>,
}

fn lease_epoch(db: &Connection, control: &WorkspaceControl, plugin: &str) -> Result<i64> {
    if !control.available() || plugin != PLUGIN_ID {
        bail!("workspace_disabled");
    }
    let epoch = db.query_row(
        "SELECT i.lifecycle_epoch FROM plugin_installations i
         JOIN plugin_runtime_state r USING(plugin_id)
         JOIN plugin_versions v ON v.plugin_id=i.plugin_id AND v.version=i.selected_version
         WHERE i.plugin_id=?1 AND i.trust_policy_id='embedded-v1' AND i.enabled_intent=1
         AND r.state='ready' AND r.stop_pending=0 AND json_extract(v.manifest_json,'$.engine')='host'
         AND EXISTS(SELECT 1 FROM json_each(r.capabilities_json) WHERE value='infinite-desktop.v1')
         AND EXISTS(SELECT 1 FROM json_each(i.granted_permissions_json) WHERE json_extract(value,'$.kind')='desktop-windows' AND json_extract(value,'$.scope')='user-selected')
         AND EXISTS(SELECT 1 FROM json_each(i.granted_permissions_json) WHERE json_extract(value,'$.kind')='desktop-launch' AND json_extract(value,'$.scope')='user-selected')",
        [plugin], |row| row.get(0),
    ).optional()?;
    epoch.ok_or_else(|| anyhow::anyhow!("workspace_disabled"))
}

fn release_status(db: &Connection, plugin: &str) -> Result<ReleaseStatus> {
    let pending_count = db.query_row(
        "SELECT COUNT(*) FROM workspace_leases WHERE plugin_id=?1 AND released_at IS NULL",
        [plugin],
        |r| r.get(0),
    )?;
    let last = db.query_row(
        "SELECT session_id,released_at,outcomes_json FROM workspace_leases
         WHERE plugin_id=?1 AND released_at IS NOT NULL ORDER BY released_at DESC,rowid DESC LIMIT 1",
        [plugin], |r| Ok((r.get(0)?, r.get(1)?, r.get::<_,String>(2)?)),
    ).optional()?;
    let last_release = match last {
        Some((session_id, released_at, json)) => Some(ReleaseReceipt {
            session_id,
            released_at,
            outcomes: serde_json::from_str(&json)?,
        }),
        None => None,
    };
    Ok(ReleaseStatus {
        pending_count,
        last_release,
    })
}

impl HostRegistry {
    pub fn open_workspace(
        &self,
        owner: Uuid,
        plugin: &str,
        request: Option<Uuid>,
    ) -> Result<Lease> {
        let mut db = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let epoch = lease_epoch(&tx, &self.workspace, plugin)?;
        let now = Instant::now();
        let mut active = self
            .workspace
            .active
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let request = request.unwrap_or_else(Uuid::now_v7);
        let previous: Option<String> = tx
            .query_row(
                "SELECT session_id FROM workspace_leases WHERE owner_id=?1 AND request_id=?2",
                params![owner.to_string(), request.to_string()],
                |r| r.get(0),
            )
            .optional()?;
        let session = if let Some(previous) = previous {
            let previous: Uuid = previous.parse()?;
            if !active.is_some_and(|(id,until)| id==previous && until>now)
                || !tx.query_row("SELECT EXISTS(SELECT 1 FROM workspace_leases WHERE session_id=?1 AND boot_id=?2 AND lifecycle_epoch=?3 AND released_at IS NULL)",
                    params![previous.to_string(), self.workspace.boot_id.to_string(), epoch], |r| r.get::<_,bool>(0))? {
                bail!("workspace_lease_stale");
            }
            previous
        } else {
            if tx.query_row("SELECT EXISTS(SELECT 1 FROM workspace_leases WHERE plugin_id=?1 AND released_at IS NULL)",
                [plugin], |r|r.get::<_,bool>(0))? { bail!("workspace_release_pending"); }
            let session = Uuid::now_v7();
            tx.execute(
                "INSERT INTO workspace_leases(session_id,boot_id,owner_id,request_id,plugin_id,lifecycle_epoch)
                 VALUES (?1,?2,?3,?4,?5,?6)",
                params![session.to_string(),self.workspace.boot_id.to_string(),owner.to_string(),request.to_string(),plugin,epoch])?;
            session
        };
        tx.commit()?;
        *active = Some((session, now + TTL));
        Ok(Lease {
            fence: LeaseFence {
                session_id: session,
                boot_id: self.workspace.boot_id,
                lifecycle_epoch: epoch,
            },
            ttl_ms: TTL.as_millis() as u64,
        })
    }

    pub fn renew_workspace(&self, owner: Uuid, fence: LeaseFence) -> Result<Lease> {
        let db = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        let epoch = lease_epoch(&db, &self.workspace, PLUGIN_ID)?;
        let now = Instant::now();
        let mut active = self
            .workspace
            .active
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if fence.boot_id != self.workspace.boot_id || fence.lifecycle_epoch != epoch
            || !active.is_some_and(|(id,until)| id==fence.session_id && until>now)
            || !db.query_row("SELECT EXISTS(SELECT 1 FROM workspace_leases WHERE session_id=?1 AND owner_id=?2 AND released_at IS NULL)",
                params![fence.session_id.to_string(),owner.to_string()], |r|r.get::<_,bool>(0))? {
            bail!("workspace_lease_stale");
        }
        *active = Some((fence.session_id, now + TTL));
        Ok(Lease {
            fence,
            ttl_ms: TTL.as_millis() as u64,
        })
    }

    pub fn release_workspace(
        &self,
        owner: Uuid,
        fence: LeaseFence,
        outcomes: &[WindowOutcome],
    ) -> Result<ReleaseStatus> {
        let mut objects = HashSet::new();
        if outcomes.len() > 1024
            || outcomes.iter().any(|o| {
                o.object_id.is_empty()
                    || o.object_id.len() > 128
                    || !o
                        .object_id
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"_:-.".contains(&c))
                    || !objects.insert(&o.object_id)
            })
        {
            bail!("workspace_invalid_receipt");
        }
        let json = serde_json::to_string(outcomes)?;
        let mut db = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let existing: Option<Option<String>> = tx.query_row(
            "SELECT outcomes_json FROM workspace_leases WHERE session_id=?1 AND owner_id=?2 AND boot_id=?3 AND lifecycle_epoch=?4",
            params![fence.session_id.to_string(),owner.to_string(),fence.boot_id.to_string(),fence.lifecycle_epoch],
            |r|r.get(0)).optional()?;
        match existing {
            Some(Some(existing)) if existing == json => (),
            Some(None) => {
                let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i64;
                tx.execute("UPDATE workspace_leases SET released_at=?1,outcomes_json=?2 WHERE session_id=?3",
                    params![now,json,fence.session_id.to_string()])?;
            }
            _ => bail!("workspace_lease_stale"),
        }
        let status = release_status(&tx, PLUGIN_ID)?;
        tx.commit()?;
        let mut active = self
            .workspace
            .active
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if active.is_some_and(|(id, _)| id == fence.session_id) {
            *active = None;
        }
        Ok(status)
    }

    pub fn workspace_release_status(&self, plugin: &str) -> Result<ReleaseStatus> {
        release_status(
            &self.connection.lock().unwrap_or_else(|p| p.into_inner()),
            plugin,
        )
    }

    pub fn pending_workspaces(&self, owner: Uuid) -> Result<Vec<LeaseFence>> {
        let db = self.connection.lock().unwrap_or_else(|p| p.into_inner());
        let mut stmt = db.prepare("SELECT session_id,boot_id,lifecycle_epoch FROM workspace_leases WHERE owner_id=?1 AND released_at IS NULL")?;
        let rows = stmt.query_map([owner.to_string()], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })?;
        rows.map(|row| {
            let (id, boot, epoch) = row?;
            Ok(LeaseFence {
                session_id: id.parse()?,
                boot_id: boot.parse()?,
                lifecycle_epoch: epoch,
            })
        })
        .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_registry::RegisterBundledPlugin;
    use std::path::Path;

    const MANIFEST: &str =
        include_str!("../../../bundled-plugins/com.mangoo.infinite-desktop/plugin.template.json");
    fn desktop(path: &Path, owner: Uuid, available: bool) -> HostRegistry {
        let mut registry = HostRegistry::open(path).unwrap();
        registry.workspace.owner_id = Some(owner);
        registry.workspace.token = Some("private-control".repeat(3));
        registry.workspace.helper_ready = available;
        registry.workspace.set_verified(true);
        let manifest: serde_json::Value = serde_json::from_str(MANIFEST).unwrap();
        registry
            .register_bundled_plugin(RegisterBundledPlugin {
                plugin_id: PLUGIN_ID,
                version: "1.0.0",
                manifest_json: MANIFEST,
                entry_relative_path: crate::plugins::HOST_ENGINE_ENTRY,
                entry_sha256: &[0; 32],
                install_root: Path::new("bundled"),
                trust_policy_id: "embedded-v1",
                requested_permissions_json: &manifest["requestedPermissions"].to_string(),
            })
            .unwrap();
        registry
            .reset_plugin_runtime_states_for_startup(true)
            .unwrap();
        registry
    }

    fn grants(registry: &HostRegistry, allow: bool) {
        let manifest: serde_json::Value = serde_json::from_str(MANIFEST).unwrap();
        let requested = if allow {
            manifest["requestedPermissions"].to_string()
        } else {
            "[]".into()
        };
        registry
            .set_plugin_grants(PLUGIN_ID, &requested, true)
            .unwrap();
        registry.finish_plugin_runtime_restart(PLUGIN_ID).unwrap();
    }

    #[test]
    fn workspace_leases_bind_to_owner_boot_and_epoch_and_keep_immutable_receipts() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("host.sqlite");
        let owner = Uuid::now_v7();
        let request = Uuid::now_v7();
        let registry = desktop(&file, owner, true);
        assert!(registry.workspace.owner(None).is_err());
        assert!(registry.workspace.owner(Some("ordinary-session")).is_err());
        assert!(registry.open_workspace(owner, PLUGIN_ID, None).is_err());
        registry.set_plugin_intent(PLUGIN_ID, true, true).unwrap();
        assert!(registry.open_workspace(owner, PLUGIN_ID, None).is_err());
        grants(&registry, true);
        let first = registry
            .open_workspace(owner, PLUGIN_ID, Some(request))
            .unwrap()
            .fence;
        assert_eq!(
            registry
                .open_workspace(owner, PLUGIN_ID, Some(request))
                .unwrap()
                .fence,
            first
        );
        assert!(registry.open_workspace(owner, PLUGIN_ID, None).is_err());
        assert!(registry
            .renew_workspace(Uuid::now_v7(), first.clone())
            .is_err());
        assert!(registry.renew_workspace(owner, first.clone()).is_ok());
        grants(&registry, false);
        assert!(registry.renew_workspace(owner, first.clone()).is_err());
        assert_eq!(
            registry
                .host_plugin(PLUGIN_ID)
                .unwrap()
                .unwrap()
                .runtime_state,
            "stopping"
        );
        grants(&registry, true);
        assert!(registry.renew_workspace(owner, first.clone()).is_err());
        assert!(registry.open_workspace(owner, PLUGIN_ID, None).is_err());
        drop(registry);

        let registry = desktop(&file, owner, true);
        assert_ne!(first.boot_id, registry.workspace.boot_id);
        assert_eq!(registry.pending_workspaces(owner).unwrap(), [first.clone()]);
        assert!(registry
            .pending_workspaces(Uuid::now_v7())
            .unwrap()
            .is_empty());
        assert!(registry.renew_workspace(owner, first.clone()).is_err());
        assert!(registry
            .release_workspace(Uuid::now_v7(), first.clone(), &[])
            .is_err());
        let receipt = [WindowOutcome {
            object_id: "card-1".into(),
            status: WindowStatus::LeftInWindows,
        }];
        assert_eq!(
            registry
                .release_workspace(owner, first.clone(), &receipt)
                .unwrap()
                .pending_count,
            0
        );
        assert!(registry
            .release_workspace(owner, first.clone(), &[])
            .is_err());
        let next = registry
            .open_workspace(owner, PLUGIN_ID, None)
            .unwrap()
            .fence;
        assert_eq!(
            registry
                .release_workspace(owner, first, &receipt)
                .unwrap()
                .pending_count,
            1
        );
        assert!(registry.renew_workspace(owner, next.clone()).is_ok());
        registry.update_workspace_manifest(false).unwrap();
        assert!(registry.renew_workspace(owner, next.clone()).is_err());
        registry.update_workspace_manifest(true).unwrap();
        assert!(registry.renew_workspace(owner, next.clone()).is_err());
        registry.release_workspace(owner, next, &[]).unwrap();
        let next = registry
            .open_workspace(owner, PLUGIN_ID, None)
            .unwrap()
            .fence;
        // Advance the monotonic deadline without sleeping or changing system time.
        *registry.workspace.active.lock().unwrap() = Some((next.session_id, Instant::now() - TTL));
        assert!(registry.renew_workspace(owner, next.clone()).is_err());
        registry.set_plugin_intent(PLUGIN_ID, false, true).unwrap();
        assert_eq!(
            registry
                .host_plugin(PLUGIN_ID)
                .unwrap()
                .unwrap()
                .runtime_state,
            "stopping"
        );
        registry.release_workspace(owner, next, &[]).unwrap();
        assert_eq!(
            registry
                .host_plugin(PLUGIN_ID)
                .unwrap()
                .unwrap()
                .runtime_state,
            "disabled"
        );
    }

    #[test]
    fn workspace_leases_require_matching_desktop_components() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Uuid::now_v7();
        let registry = desktop(&dir.path().join("host.sqlite"), owner, false);
        registry.set_plugin_intent(PLUGIN_ID, true, true).unwrap();
        grants(&registry, true);
        let status = registry.host_plugin(PLUGIN_ID).unwrap().unwrap();
        assert_eq!(status.runtime_state, "incompatible");
        assert_eq!(status.capabilities, serde_json::json!([]));
        assert!(registry.open_workspace(owner, PLUGIN_ID, None).is_err());
    }
}
