use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde::Serialize;
use unicode_normalization::UnicodeNormalization;

use super::{
    ensure_folder_chain_for_path_in_transaction, mark_folder_subtree_missing, unix_timestamp,
    Database,
};

const MAX_EXCLUSION_CANDIDATES: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootExcludedDirectoryRecord {
    pub id: i64,
    pub root_id: i64,
    pub relative_path: String,
    pub exists_on_disk: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootExclusionCandidateRecord {
    pub name: String,
    pub relative_path: String,
    pub excluded: bool,
    pub has_children: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootExclusionAddResult {
    pub item: RootExcludedDirectoryRecord,
    pub items: Vec<RootExcludedDirectoryRecord>,
    pub retired_folders: usize,
    pub retired_files: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootExclusionRemoveResult {
    pub removed: RootExcludedDirectoryRecord,
    pub items: Vec<RootExcludedDirectoryRecord>,
    pub rescan_queued: bool,
    pub task_id: Option<i64>,
}

#[derive(Debug)]
pub enum RootExclusionError {
    RootNotFound,
    FolderNotFound,
    InvalidPath(String),
    Other(anyhow::Error),
}

impl From<anyhow::Error> for RootExclusionError {
    fn from(error: anyhow::Error) -> Self {
        Self::Other(error)
    }
}

impl From<rusqlite::Error> for RootExclusionError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Other(error.into())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RootExclusionMatcher {
    normalized_prefixes: Vec<String>,
}

impl RootExclusionMatcher {
    pub fn from_normalized_prefixes(mut prefixes: Vec<String>) -> Self {
        prefixes.sort_unstable();
        prefixes.dedup();
        Self {
            normalized_prefixes: prefixes,
        }
    }

    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.normalized_prefixes.is_empty()
    }

    pub fn matches_relative_normalized(&self, relative_normalized: &str) -> bool {
        if relative_normalized.is_empty() || self.normalized_prefixes.is_empty() {
            return false;
        }
        self.normalized_prefixes.iter().any(|prefix| {
            relative_normalized == prefix
                || (relative_normalized.starts_with(prefix)
                    && relative_normalized.as_bytes().get(prefix.len()) == Some(&b'/'))
        })
    }

    pub fn matches_path(&self, root_path: &Path, path: &Path) -> bool {
        if self.normalized_prefixes.is_empty() {
            return false;
        }
        let Some(relative_normalized) = relative_normalized_under_root(root_path, path) else {
            return false;
        };
        self.matches_relative_normalized(&relative_normalized)
    }
}

fn strip_verbatim_prefix(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.to_string()
    }
}

fn normalized_path_segments(path_str: &str) -> Vec<String> {
    let cleaned = strip_verbatim_prefix(path_str);
    cleaned
        .split(['/', '\\'])
        .filter(|segment| !segment.is_empty())
        .map(|segment| segment.nfc().collect::<String>())
        .collect()
}

fn is_windows_drive_or_unc_absolute(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
        || raw.starts_with(r"\\")
        || raw.starts_with("//")
}

fn relative_normalized_under_root(root_path: &Path, path: &Path) -> Option<String> {
    if let Ok(relative) = path.strip_prefix(root_path) {
        let mut parts = Vec::new();
        for component in relative.components() {
            match component {
                Component::Normal(name) => {
                    let s: String = name.to_string_lossy().nfc().collect();
                    if !s.is_empty() {
                        parts.push(s.to_lowercase());
                    }
                }
                Component::CurDir => {}
                _ => return None,
            }
        }
        return (!parts.is_empty()).then(|| parts.join("/"));
    }

    let root_segments = normalized_path_segments(&root_path.to_string_lossy());
    let path_segments = normalized_path_segments(&path.to_string_lossy());
    if path_segments.len() <= root_segments.len() {
        return None;
    }
    let prefix_matches = root_segments
        .iter()
        .zip(path_segments.iter())
        .all(|(left, right)| {
            if cfg!(windows) {
                left.eq_ignore_ascii_case(right) || left.to_lowercase() == right.to_lowercase()
            } else {
                left == right
            }
        });
    if !prefix_matches {
        return None;
    }
    let rel: Vec<String> = path_segments[root_segments.len()..]
        .iter()
        .map(|segment| segment.to_lowercase())
        .collect();
    (!rel.is_empty()).then(|| rel.join("/"))
}

pub(crate) fn normalize_root_relative_path(
    root_path: &Path,
    raw: &str,
) -> Result<(String, String), RootExclusionError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(RootExclusionError::InvalidPath(
            "请输入要排除的子目录路径".to_string(),
        ));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(RootExclusionError::InvalidPath(
            "目录路径包含无效字符".to_string(),
        ));
    }

    let relative_segments: Vec<String> =
        if Path::new(trimmed).is_absolute() || is_windows_drive_or_unc_absolute(trimmed) {
            let root_segments = normalized_path_segments(&root_path.to_string_lossy());
            let candidate_segments = normalized_path_segments(trimmed);
            if candidate_segments.len() < root_segments.len() {
                return Err(RootExclusionError::InvalidPath(
                    "所选目录必须位于当前根目录内部".to_string(),
                ));
            }
            let prefix_matches =
                root_segments
                    .iter()
                    .zip(candidate_segments.iter())
                    .all(|(left, right)| {
                        if cfg!(windows) {
                            left.eq_ignore_ascii_case(right)
                                || left.to_lowercase() == right.to_lowercase()
                        } else {
                            left == right
                        }
                    });
            if !prefix_matches {
                return Err(RootExclusionError::InvalidPath(
                    "所选目录必须位于当前根目录内部".to_string(),
                ));
            }
            if candidate_segments.len() == root_segments.len() {
                return Err(RootExclusionError::InvalidPath(
                    "不能排除根目录本身，请选择其子目录".to_string(),
                ));
            }
            candidate_segments[root_segments.len()..].to_vec()
        } else {
            let trimmed_slashes = trimmed.trim_matches(['/', '\\']);
            if trimmed_slashes.is_empty() {
                return Err(RootExclusionError::InvalidPath(
                    "不能排除根目录本身，请输入子目录路径".to_string(),
                ));
            }
            let mut segments = Vec::new();
            for part in trimmed_slashes.split(['/', '\\']) {
                if part.is_empty() {
                    continue;
                }
                if part == "." || part == ".." || part.contains(':') {
                    return Err(RootExclusionError::InvalidPath(
                        "目录路径必须为根目录内的有效相对路径".to_string(),
                    ));
                }
                segments.push(part.nfc().collect::<String>());
            }
            segments
        };

    if relative_segments.is_empty() {
        return Err(RootExclusionError::InvalidPath(
            "请输入要排除的子目录路径".to_string(),
        ));
    }
    if relative_segments
        .iter()
        .any(|segment| segment == "." || segment == ".." || segment.contains(':'))
    {
        return Err(RootExclusionError::InvalidPath(
            "目录路径必须为根目录内的有效相对路径".to_string(),
        ));
    }

    let relative_path = relative_segments.join("/");
    let normalized_path = relative_path.to_lowercase();
    Ok((relative_path, normalized_path))
}

fn path_exists_under_root(root_path: &Path, relative_path: &str) -> bool {
    resolve_disk_path_under_root(root_path, relative_path).is_some()
}

fn resolve_disk_path_under_root(root_path: &Path, relative_path: &str) -> Option<PathBuf> {
    let mut current = root_path.to_path_buf();
    for segment in relative_path.split('/').filter(|s| !s.is_empty()) {
        let direct = current.join(segment);
        if cfg!(windows) {
            let segment_nfc: String = segment.nfc().collect();
            let segment_lower = segment_nfc.to_lowercase();
            let mut matched_exact: Option<PathBuf> = None;
            let mut matched_ci: Option<PathBuf> = None;
            if let Ok(entries) = std::fs::read_dir(&current) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if !path.is_dir() {
                        continue;
                    }
                    let name: String = entry.file_name().to_string_lossy().nfc().collect();
                    if name == segment_nfc {
                        matched_exact = Some(path);
                        break;
                    }
                    if matched_ci.is_none() && name.to_lowercase() == segment_lower {
                        matched_ci = Some(path);
                    }
                }
            }
            if let Some(found) = matched_exact.or(matched_ci) {
                current = found;
            } else if direct.is_dir() {
                current = direct;
            } else {
                return None;
            }
        } else if direct.is_dir() {
            current = direct;
        } else {
            return None;
        }
    }
    current.is_dir().then_some(current)
}

fn enabled_root_path_in_tx(
    transaction: &Transaction<'_>,
    root_id: i64,
) -> Result<PathBuf, RootExclusionError> {
    let path: Option<String> = transaction
        .query_row(
            "SELECT path FROM roots WHERE id = ?1 AND enabled = 1 AND pending_delete_at IS NULL",
            [root_id],
            |row| row.get(0),
        )
        .optional()?;
    path.map(PathBuf::from)
        .ok_or(RootExclusionError::RootNotFound)
}

fn list_exclusions_in_tx(
    transaction: &Transaction<'_>,
    root_id: i64,
    root_path: &Path,
) -> Result<Vec<RootExcludedDirectoryRecord>, RootExclusionError> {
    let mut statement = transaction.prepare(
        r#"
        SELECT id, root_id, relative_path, created_at
        FROM root_excluded_directories
        WHERE root_id = ?1
        ORDER BY normalized_path ASC, id ASC
        "#,
    )?;
    let rows = statement.query_map([root_id], |row| {
        let relative_path: String = row.get(2)?;
        Ok(RootExcludedDirectoryRecord {
            id: row.get(0)?,
            root_id: row.get(1)?,
            exists_on_disk: path_exists_under_root(root_path, &relative_path),
            relative_path,
            created_at: row.get(3)?,
        })
    })?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

fn resolve_folder_relative_path_in_tx(
    transaction: &Transaction<'_>,
    root_id: i64,
    folder_id: i64,
) -> Result<(String, String), RootExclusionError> {
    let mut segments = Vec::new();
    let mut current_id = folder_id;
    let mut visited = HashSet::new();
    loop {
        if !visited.insert(current_id) {
            return Err(RootExclusionError::InvalidPath(
                "文件夹层级存在循环引用".to_string(),
            ));
        }
        let row: Option<(i64, Option<i64>, String)> = transaction
            .query_row(
                "SELECT root_id, parent_id, name FROM folders WHERE id = ?1",
                [current_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((folder_root_id, parent_id, name)) = row else {
            return Err(RootExclusionError::FolderNotFound);
        };
        if folder_root_id != root_id {
            return Err(RootExclusionError::FolderNotFound);
        }
        match parent_id {
            None => {
                if !name.is_empty() {
                    segments.push(name.nfc().collect::<String>());
                }
                break;
            }
            Some(parent) => {
                segments.push(name.nfc().collect::<String>());
                current_id = parent;
            }
        }
    }
    if segments.is_empty() {
        return Err(RootExclusionError::InvalidPath(
            "不能排除根目录本身".to_string(),
        ));
    }
    segments.reverse();
    let relative_path = segments.join("/");
    let normalized_path = relative_path.to_lowercase();
    Ok((relative_path, normalized_path))
}

fn find_active_folders_by_relative_path_in_tx(
    transaction: &Transaction<'_>,
    root_id: i64,
    relative_path: &str,
) -> anyhow::Result<Vec<i64>> {
    let Some(root_folder_id): Option<i64> = transaction
        .query_row(
            "SELECT id FROM folders WHERE root_id = ?1 AND parent_id IS NULL AND name = ''",
            [root_id],
            |row| row.get(0),
        )
        .optional()?
    else {
        return Ok(Vec::new());
    };

    let mut current_ids = vec![root_folder_id];
    for segment in relative_path.split('/').filter(|s| !s.is_empty()) {
        let mut next_ids = Vec::new();
        let lower_segment = segment.to_lowercase();
        let mut statement = transaction.prepare_cached(
            r#"
            SELECT id, name
            FROM folders
            WHERE root_id = ?1 AND parent_id = ?2 AND status = 'active'
            "#,
        )?;
        for parent_id in current_ids {
            let mut rows = statement.query(params![root_id, parent_id])?;
            while let Some(row) = rows.next()? {
                let id: i64 = row.get(0)?;
                let name: String = row.get(1)?;
                let normalized: String = name.nfc().collect::<String>().to_lowercase();
                if normalized == lower_segment {
                    next_ids.push(id);
                }
            }
        }
        if next_ids.is_empty() {
            return Ok(Vec::new());
        }
        current_ids = next_ids;
    }
    Ok(current_ids)
}

fn count_active_subtree_in_tx(
    transaction: &Transaction<'_>,
    folder_id: i64,
) -> anyhow::Result<(usize, usize)> {
    let (folders, files): (i64, i64) = transaction.query_row(
        r#"
        WITH RECURSIVE subtree(id, root_id) AS (
          SELECT id, root_id FROM folders WHERE id = ?1 AND status = 'active'
          UNION ALL
          SELECT folders.id, folders.root_id
          FROM folders
          JOIN subtree ON folders.parent_id = subtree.id
          WHERE folders.status = 'active'
        )
        SELECT
          COUNT(subtree.id),
          COALESCE(SUM(COALESCE(fc.file_count, 0)), 0)
        FROM subtree
        LEFT JOIN folder_file_counts fc
          ON fc.root_id = subtree.root_id
         AND fc.folder_id = subtree.id
        "#,
        [folder_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok((folders.max(0) as usize, files.max(0) as usize))
}

fn directory_has_child_dir(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten().take(64) {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        if cfg!(windows)
            && entry
                .metadata()
                .ok()
                .is_some_and(|meta| crate::sync::file_policy::is_link(&meta))
        {
            continue;
        }
        if file_type.is_dir() {
            return true;
        }
    }
    false
}

impl Database {
    pub fn root_exclusion_matcher(&self, root_id: i64) -> anyhow::Result<RootExclusionMatcher> {
        let mut statement = self.connection.prepare_cached(
            "SELECT normalized_path FROM root_excluded_directories WHERE root_id = ?1",
        )?;
        let rows = statement.query_map([root_id], |row| row.get::<_, String>(0))?;
        let mut prefixes = Vec::new();
        for row in rows {
            prefixes.push(row?);
        }
        Ok(RootExclusionMatcher::from_normalized_prefixes(prefixes))
    }

    pub fn is_root_excluded_path(
        &self,
        root_id: i64,
        root_path: &Path,
        path: &Path,
    ) -> anyhow::Result<bool> {
        let matcher = self.root_exclusion_matcher(root_id)?;
        Ok(matcher.matches_path(root_path, path))
    }

    pub fn list_root_exclusions(
        &self,
        root_id: i64,
    ) -> Result<Vec<RootExcludedDirectoryRecord>, RootExclusionError> {
        let transaction = self.connection.unchecked_transaction()?;
        let root_path = enabled_root_path_in_tx(&transaction, root_id)?;
        let items = list_exclusions_in_tx(&transaction, root_id, &root_path)?;
        transaction.commit()?;
        Ok(items)
    }

    pub fn list_root_exclusion_candidates(
        &self,
        root_id: i64,
        parent_relative: Option<&str>,
    ) -> Result<Vec<RootExclusionCandidateRecord>, RootExclusionError> {
        let root_path: PathBuf = self
            .connection
            .query_row(
                "SELECT path FROM roots WHERE id = ?1 AND enabled = 1 AND pending_delete_at IS NULL",
                [root_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .map(PathBuf::from)
            .ok_or(RootExclusionError::RootNotFound)?;

        let parent_clean = match parent_relative.map(str::trim).filter(|s| !s.is_empty()) {
            Some(parent) => Some(normalize_root_relative_path(&root_path, parent)?.0),
            None => None,
        };

        let mut target_dir = root_path.clone();
        if let Some(ref rel) = parent_clean {
            for segment in rel.split('/') {
                target_dir.push(segment);
            }
        }
        if !target_dir.is_dir() {
            return Ok(Vec::new());
        }
        if crate::sync::file_policy::require_no_links(&root_path, &target_dir).is_err() {
            return Err(RootExclusionError::InvalidPath(
                "不支持通过符号链接浏览目录".to_string(),
            ));
        }

        let matcher = self.root_exclusion_matcher(root_id)?;
        let entries = match std::fs::read_dir(&target_dir) {
            Ok(entries) => entries,
            Err(_) => return Ok(Vec::new()),
        };

        let mut candidates = Vec::new();
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_symlink() {
                continue;
            }
            if cfg!(windows)
                && entry
                    .metadata()
                    .ok()
                    .is_some_and(|meta| crate::sync::file_policy::is_link(&meta))
            {
                continue;
            }
            if !file_type.is_dir() {
                continue;
            }
            let entry_path = entry.path();
            if self
                .is_owned_collection_path(&root_path, &entry_path)
                .unwrap_or(false)
            {
                continue;
            }
            let name: String = entry.file_name().to_string_lossy().nfc().collect();
            if name.is_empty() {
                continue;
            }
            let relative_path = match parent_clean.as_deref() {
                Some(parent) => format!("{parent}/{name}"),
                None => name.clone(),
            };
            let normalized = relative_path.to_lowercase();
            let excluded = matcher.matches_relative_normalized(&normalized);
            let has_children = !excluded && directory_has_child_dir(&entry_path);
            candidates.push(RootExclusionCandidateRecord {
                name,
                relative_path,
                excluded,
                has_children,
            });
        }

        candidates.sort_by(|left, right| {
            left.name
                .to_lowercase()
                .cmp(&right.name.to_lowercase())
                .then_with(|| left.name.cmp(&right.name))
        });
        candidates.truncate(MAX_EXCLUSION_CANDIDATES);
        Ok(candidates)
    }

    pub fn add_root_exclusion(
        &self,
        root_id: i64,
        path: Option<&str>,
        folder_id: Option<i64>,
    ) -> Result<RootExclusionAddResult, RootExclusionError> {
        let transaction =
            Transaction::new_unchecked(&self.connection, TransactionBehavior::Immediate)?;
        let root_path = enabled_root_path_in_tx(&transaction, root_id)?;

        let (relative_path, normalized_path) = match (path, folder_id) {
            (Some(raw_path), None) => normalize_root_relative_path(&root_path, raw_path)?,
            (None, Some(folder_id)) => {
                resolve_folder_relative_path_in_tx(&transaction, root_id, folder_id)?
            }
            _ => {
                return Err(RootExclusionError::InvalidPath(
                    "必须提供目录路径或文件夹 ID".to_string(),
                ));
            }
        };

        let now = unix_timestamp();
        transaction.execute(
            r#"
            INSERT INTO root_excluded_directories(root_id, relative_path, normalized_path, created_at)
            VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT(root_id, normalized_path) DO NOTHING
            "#,
            params![root_id, &relative_path, &normalized_path, now],
        )?;

        let item = transaction.query_row(
            r#"
            SELECT id, root_id, relative_path, created_at
            FROM root_excluded_directories
            WHERE root_id = ?1 AND normalized_path = ?2
            "#,
            params![root_id, &normalized_path],
            |row| {
                let rel: String = row.get(2)?;
                Ok(RootExcludedDirectoryRecord {
                    id: row.get(0)?,
                    root_id: row.get(1)?,
                    exists_on_disk: path_exists_under_root(&root_path, &rel),
                    relative_path: rel,
                    created_at: row.get(3)?,
                })
            },
        )?;

        let mut matched_ids =
            find_active_folders_by_relative_path_in_tx(&transaction, root_id, &relative_path)?;
        if let Some(explicit_folder_id) = folder_id {
            if !matched_ids.contains(&explicit_folder_id) {
                matched_ids.push(explicit_folder_id);
            }
        }

        let mut retired_folders = 0usize;
        let mut retired_files = 0usize;
        for matched_id in matched_ids {
            let (folder_count, file_count) = count_active_subtree_in_tx(&transaction, matched_id)?;
            if folder_count > 0 || file_count > 0 {
                mark_folder_subtree_missing(&transaction, matched_id)?;
                retired_folders += folder_count;
                retired_files += file_count;
            }
        }

        let (_, cancelled_notifications) = if retired_folders > 0 {
            self.cancel_pending_interactive_folder_scan_tasks_for_inactive_folders_in_tx(
                &transaction,
            )?
        } else {
            (0, super::NotificationCommitOutcome::NONE)
        };

        let items = list_exclusions_in_tx(&transaction, root_id, &root_path)?;
        transaction.commit()?;
        self.publish_task_notification_after_commit(cancelled_notifications);
        self.browse.bump_exclusions();

        Ok(RootExclusionAddResult {
            item,
            items,
            retired_folders,
            retired_files,
        })
    }

    pub fn remove_root_exclusion(
        &self,
        root_id: i64,
        exclusion_id: i64,
    ) -> Result<
        Option<(
            RootExcludedDirectoryRecord,
            Vec<RootExcludedDirectoryRecord>,
            Option<i64>,
        )>,
        RootExclusionError,
    > {
        let transaction =
            Transaction::new_unchecked(&self.connection, TransactionBehavior::Immediate)?;
        let root_path = enabled_root_path_in_tx(&transaction, root_id)?;

        let existing: Option<(RootExcludedDirectoryRecord, String)> = transaction
            .query_row(
                r#"
                SELECT id, root_id, relative_path, normalized_path, created_at
                FROM root_excluded_directories
                WHERE id = ?1 AND root_id = ?2
                "#,
                params![exclusion_id, root_id],
                |row| {
                    let rel: String = row.get(2)?;
                    let normalized: String = row.get(3)?;
                    Ok((
                        RootExcludedDirectoryRecord {
                            id: row.get(0)?,
                            root_id: row.get(1)?,
                            exists_on_disk: path_exists_under_root(&root_path, &rel),
                            relative_path: rel,
                            created_at: row.get(4)?,
                        },
                        normalized,
                    ))
                },
            )
            .optional()?;

        let Some((removed, removed_normalized)) = existing else {
            transaction.commit()?;
            return Ok(None);
        };

        transaction.execute(
            "DELETE FROM root_excluded_directories WHERE id = ?1 AND root_id = ?2",
            params![exclusion_id, root_id],
        )?;

        let remaining_prefixes = {
            let mut statement = transaction.prepare(
                "SELECT normalized_path FROM root_excluded_directories WHERE root_id = ?1",
            )?;
            let rows = statement.query_map([root_id], |row| row.get::<_, String>(0))?;
            let mut prefixes = Vec::new();
            for row in rows {
                prefixes.push(row?);
            }
            prefixes
        };
        let remaining_matcher = RootExclusionMatcher::from_normalized_prefixes(remaining_prefixes);

        let restored_folder_id =
            if !remaining_matcher.matches_relative_normalized(&removed_normalized) {
                if let Some(target_path) =
                    resolve_disk_path_under_root(&root_path, &removed.relative_path)
                {
                    if crate::sync::file_policy::require_no_links(&root_path, &target_path).is_ok()
                        && !self
                            .is_owned_collection_path(&root_path, &target_path)
                            .unwrap_or(false)
                    {
                        Some(ensure_folder_chain_for_path_in_transaction(
                            &transaction,
                            root_id,
                            &root_path,
                            &target_path,
                        )?)
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            };

        let items = list_exclusions_in_tx(&transaction, root_id, &root_path)?;
        transaction.commit()?;
        self.browse.bump_exclusions();

        Ok(Some((removed, items, restored_folder_id)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{FileUpsert, FolderUpsert, NewRoot};

    fn test_db() -> Database {
        let db = Database::open_in_memory().expect("in-memory db");
        db.apply_migrations().expect("migrations");
        db
    }

    #[test]
    fn root_exclusion_matcher_respects_segment_boundaries() {
        let matcher = RootExclusionMatcher::from_normalized_prefixes(vec![
            ".moon".to_string(),
            "project/temp".to_string(),
        ]);
        let root = Path::new(r"D:\Moon Art");
        assert!(matcher.matches_path(root, Path::new(r"D:\Moon Art\.moon")));
        assert!(matcher.matches_path(root, Path::new(r"D:\Moon Art\.MOON\trash\a.png")));
        assert!(!matcher.matches_path(root, Path::new(r"D:\Moon Art\.moonlight")));
        assert!(!matcher.matches_path(root, Path::new(r"D:\Moon Art\.moonlight\a.png")));
        assert!(matcher.matches_path(root, Path::new(r"D:\Moon Art\project\temp\file.jpg")));
        assert!(!matcher.matches_path(root, Path::new(r"D:\Moon Art\project\temporary")));
    }

    #[test]
    fn root_exclusion_normalization_rejects_invalid_and_outside_paths() {
        let root = Path::new(r"D:\Moon Art");
        assert!(normalize_root_relative_path(root, "").is_err());
        assert!(normalize_root_relative_path(root, "..").is_err());
        assert!(normalize_root_relative_path(root, "a/../b").is_err());
        assert!(normalize_root_relative_path(root, r"D:\Moon Art").is_err());
        assert!(normalize_root_relative_path(root, r"D:\Other\sub").is_err());
        assert_eq!(
            normalize_root_relative_path(root, r"D:\moon art\.moon\trash\").unwrap(),
            (".moon/trash".to_string(), ".moon/trash".to_string())
        );
        assert_eq!(
            normalize_root_relative_path(root, r"\.moon\").unwrap(),
            (".moon".to_string(), ".moon".to_string())
        );
    }

    #[test]
    fn root_exclusion_add_retires_existing_subtree_and_updates_counts() {
        let temp = tempfile::tempdir().unwrap();
        let root_path = temp.path();
        std::fs::create_dir_all(root_path.join(".moon/trash")).unwrap();
        std::fs::create_dir_all(root_path.join("keep")).unwrap();

        let db = test_db();
        let root_id = db
            .add_root(NewRoot {
                path: root_path.to_string_lossy().into_owned(),
                display_name: "Art".into(),
            })
            .unwrap();
        let root_folder = db
            .upsert_folder(FolderUpsert {
                root_id,
                parent_id: None,
                name: String::new(),
                path_hash: "r".into(),
                mtime: Some(1),
            })
            .unwrap();
        let moon = db
            .upsert_folder(FolderUpsert {
                root_id,
                parent_id: Some(root_folder),
                name: ".moon".into(),
                path_hash: "m".into(),
                mtime: Some(1),
            })
            .unwrap();
        let trash = db
            .upsert_folder(FolderUpsert {
                root_id,
                parent_id: Some(moon),
                name: "trash".into(),
                path_hash: "t".into(),
                mtime: Some(1),
            })
            .unwrap();
        let keep = db
            .upsert_folder(FolderUpsert {
                root_id,
                parent_id: Some(root_folder),
                name: "keep".into(),
                path_hash: "k".into(),
                mtime: Some(1),
            })
            .unwrap();

        db.upsert_file(FileUpsert {
            root_id,
            folder_id: trash,
            name: "junk.png".into(),
            ext: ".png".into(),
            size: 100,
            mtime: 1,
            ctime: None,
            file_key: None,
        })
        .unwrap();
        db.upsert_file(FileUpsert {
            root_id,
            folder_id: keep,
            name: "good.png".into(),
            ext: ".png".into(),
            size: 100,
            mtime: 1,
            ctime: None,
            file_key: None,
        })
        .unwrap();

        assert_eq!(db.get_root(root_id).unwrap().unwrap().file_count, 2);

        let result = db.add_root_exclusion(root_id, Some(".moon"), None).unwrap();
        assert_eq!(result.retired_folders, 2);
        assert_eq!(result.retired_files, 1);
        assert_eq!(result.items.len(), 1);
        assert!(result.item.exists_on_disk);

        let root_after = db.get_root(root_id).unwrap().unwrap();
        assert_eq!(root_after.file_count, 1);
        assert_eq!(root_after.excluded_directory_count, 1);

        let candidates = db.list_root_exclusion_candidates(root_id, None).unwrap();
        assert_eq!(candidates.len(), 2);
        assert!(candidates.iter().any(|c| c.name == ".moon" && c.excluded));
        assert!(candidates.iter().any(|c| c.name == "keep" && !c.excluded));

        let removed = db
            .remove_root_exclusion(root_id, result.item.id)
            .unwrap()
            .unwrap();
        assert_eq!(removed.0.relative_path, ".moon");
        assert!(removed.1.is_empty());
        assert_eq!(removed.2, Some(moon));
        assert!(db
            .list_folder_children(root_folder)
            .unwrap()
            .iter()
            .any(|folder| folder.id == moon && folder.name == ".moon"));
        assert_eq!(
            db.get_root(root_id)
                .unwrap()
                .unwrap()
                .excluded_directory_count,
            0
        );
    }

    #[test]
    fn root_exclusion_remove_skips_restore_while_covered_by_ancestor_exclusion() {
        let temp = tempfile::tempdir().unwrap();
        let root_path = temp.path();
        std::fs::create_dir_all(root_path.join("a/b")).unwrap();

        let db = test_db();
        let root_id = db
            .add_root(NewRoot {
                path: root_path.to_string_lossy().into_owned(),
                display_name: "Overlap".into(),
            })
            .unwrap();
        let root_folder = db
            .upsert_folder(FolderUpsert {
                root_id,
                parent_id: None,
                name: String::new(),
                path_hash: "r".into(),
                mtime: Some(1),
            })
            .unwrap();
        let folder_a = db
            .upsert_folder(FolderUpsert {
                root_id,
                parent_id: Some(root_folder),
                name: "a".into(),
                path_hash: "a".into(),
                mtime: Some(1),
            })
            .unwrap();
        let _folder_b = db
            .upsert_folder(FolderUpsert {
                root_id,
                parent_id: Some(folder_a),
                name: "b".into(),
                path_hash: "b".into(),
                mtime: Some(1),
            })
            .unwrap();

        let ex_a = db.add_root_exclusion(root_id, Some("a"), None).unwrap();
        let ex_b = db.add_root_exclusion(root_id, Some("a/b"), None).unwrap();

        // Removing a/b while a is still excluded must not reactivate a/b.
        let removed_b = db
            .remove_root_exclusion(root_id, ex_b.item.id)
            .unwrap()
            .unwrap();
        assert_eq!(removed_b.2, None);
        assert!(db.list_folder_children(root_folder).unwrap().is_empty());

        // Removing a reactivates folder_a immediately.
        let removed_a = db
            .remove_root_exclusion(root_id, ex_a.item.id)
            .unwrap()
            .unwrap();
        assert_eq!(removed_a.2, Some(folder_a));
        assert!(db
            .list_folder_children(root_folder)
            .unwrap()
            .iter()
            .any(|folder| folder.id == folder_a && folder.name == "a"));
    }
}
