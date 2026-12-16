use super::{validate_name, FsOpsError, FsOpsErrorCode, FsOpsResult};
use crate::db::{Database, FileUpsert};
use crate::library_path::{local_file_identity, MarkerDirectoryGuard};
use rusqlite::OptionalExtension;
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::io::{self, Write};
use std::path::Path;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CreateWebLinkRequest {
    pub name: String,
    pub address: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebLinkCreated {
    pub name: String,
    pub file_id: Option<i64>,
}

fn shortcut(address: &str) -> FsOpsResult<String> {
    let invalid = || {
        FsOpsError::new(
            FsOpsErrorCode::InvalidRequest,
            "Invalid HTTP or HTTPS address",
        )
    };
    if address.len() > 8192
        || address.contains('\\')
        || address.chars().any(char::is_control)
        || !address.split_once("://").is_some_and(|(scheme, _)| {
            scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
        })
    {
        return Err(invalid());
    }
    let url = url::Url::parse(address).map_err(|_| invalid())?;
    if url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > 8192
    {
        return Err(invalid());
    }
    Ok(format!("[InternetShortcut]\r\nURL={url}\r\n"))
}

fn unavailable() -> FsOpsError {
    FsOpsError::new(FsOpsErrorCode::NotFound, "Unknown or unavailable folder")
}

fn save_error(error: io::Error) -> FsOpsError {
    if error.kind() == io::ErrorKind::AlreadyExists {
        FsOpsError::new(
            FsOpsErrorCode::NameConflict,
            "A file with this name already exists",
        )
    } else {
        FsOpsError::new(FsOpsErrorCode::FsError, "Unable to save web link")
    }
}

pub(crate) fn create_web_link(
    db: &Database,
    folder_id: i64,
    request: CreateWebLinkRequest,
) -> FsOpsResult<WebLinkCreated> {
    let stem = request.name.trim();
    validate_name(stem)?;
    let name = format!("{stem}.url");
    validate_name(&name)?;
    let bytes = shortcut(&request.address)?;
    let (root_id, root_path) = db
        .connection_for_fsops()
        .query_row(
            "SELECT r.id,r.path FROM folders f JOIN roots r ON r.id=f.root_id
         WHERE f.id=?1 AND f.status='active' AND r.enabled=1 AND r.pending_delete_at IS NULL",
            [folder_id],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
        .ok_or_else(unavailable)?;
    let root = Path::new(&root_path);
    let parent = db
        .resolve_folder_source_path(folder_id)?
        .ok_or_else(unavailable)?;
    let target = parent.join(&name);
    if !db.captures_all_files(root_id)?
        || db.get_folder_id_by_path(root_id, root, &parent)? != Some(folder_id)
        || crate::sync::file_policy::require_no_links(root, &parent).is_err()
        || db.is_owned_collection_path(root, &target)?
    {
        return Err(unavailable());
    }
    if let Some(token) = db.sync_root_binding_token_for_root_id(root_id)? {
        if !db.sync_root_binding_token_is_watchable(&token)? {
            return Err(FsOpsError::new(
                FsOpsErrorCode::OutsideRoot,
                "Root is changing",
            ));
        }
    }
    let directory = MarkerDirectoryGuard::open(&parent).map_err(save_error)?;
    if super::file_exists_in_folder_conn(db.connection_for_fsops(), folder_id, &name)?
        || std::fs::symlink_metadata(&target).is_ok()
    {
        return Err(save_error(io::ErrorKind::AlreadyExists.into()));
    }
    let temporary = format!(".mangoo-weblink-{}.tmp", uuid::Uuid::now_v7());
    let leaf = OsStr::new(&temporary);
    let mut file = directory.open_temporary(leaf, true).map_err(save_error)?;
    let identity = directory.file_identity(&file).map_err(save_error)?;
    let published = file
        .write_all(bytes.as_bytes())
        .and_then(|_| file.sync_all())
        .and_then(|_| directory.publish_to(&file, leaf, &directory, OsStr::new(&name)));
    drop(file);
    if published.is_err() || !cfg!(windows) {
        let _ = directory.delete_file_child_expected(leaf, &identity);
    }
    published.map_err(save_error)?;

    // Publishing is the commit point. A late index failure must not prompt a second save.
    let file_id = index_shortcut(db, root_id, folder_id, root, &target, &identity, &bytes)
        .inspect_err(|_| tracing::warn!(folder_id, "saved web link awaits index reconciliation"))
        .ok();
    db.browse.watch_changed(root_id, Some(&target));
    Ok(WebLinkCreated { name, file_id })
}

fn index_shortcut(
    db: &Database,
    root_id: i64,
    folder_id: i64,
    root: &Path,
    path: &Path,
    identity: &str,
    bytes: &str,
) -> anyhow::Result<i64> {
    let metadata = std::fs::symlink_metadata(path)?;
    anyhow::ensure!(metadata.is_file() && local_file_identity(path)? == identity);
    let seconds = |time: io::Result<std::time::SystemTime>| {
        time.ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .map(|duration| duration.as_secs() as i64)
    };
    db.upsert_external_media_file(
        FileUpsert {
            root_id,
            folder_id,
            name: crate::sync::file_policy::unicode_name(path)?,
            ext: ".url".to_owned(),
            size: i64::try_from(metadata.len())?,
            mtime: seconds(metadata.modified()).unwrap_or(0),
            ctime: seconds(metadata.created()),
            file_key: Some(identity.to_owned()),
        },
        None,
        local_file_identity(root)?.as_bytes(),
        identity.as_bytes(),
        Some(&Sha256::digest(bytes.as_bytes())),
        path,
    )
}
