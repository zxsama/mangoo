use super::*;
use serde::Deserialize;
use sha2::{Digest, Sha256};

const MAX_DIRECTORY_DEPTH: i64 = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DirectorySortOrder {
    NameAsc,
    NameDesc,
    Manual,
}

impl DirectorySortOrder {
    fn as_str(self) -> &'static str {
        match self {
            Self::NameAsc => "name_asc",
            Self::NameDesc => "name_desc",
            Self::Manual => "manual",
        }
    }

    fn from_db(value: &str) -> anyhow::Result<Self> {
        match value {
            "name_asc" => Ok(Self::NameAsc),
            "name_desc" => Ok(Self::NameDesc),
            "manual" => Ok(Self::Manual),
            _ => anyhow::bail!("invalid stored directory sort order"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FolderReorderPlacement {
    Before,
    After,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReorderFolderChildrenRequest {
    pub moved_folder_id: i64,
    pub anchor_folder_id: i64,
    pub placement: FolderReorderPlacement,
}

#[derive(Debug)]
pub enum FolderReorderError {
    NotFound(String),
    Invalid(String),
    Other(anyhow::Error),
}

impl From<anyhow::Error> for FolderReorderError {
    fn from(value: anyhow::Error) -> Self {
        Self::Other(value)
    }
}

impl From<rusqlite::Error> for FolderReorderError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Other(value.into())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DirectorySortRule {
    pub order: DirectorySortOrder,
    pub recursive: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectorySortSource {
    pub root_id: i64,
    pub folder_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectorySortState {
    pub root_id: i64,
    pub folder_id: Option<i64>,
    pub explicit_rule: Option<DirectorySortRule>,
    pub effective_order: DirectorySortOrder,
    pub source: Option<DirectorySortSource>,
    pub revision: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectorySortMutationResult {
    pub state: DirectorySortState,
    pub invalidate_descendants: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderChildrenPage {
    pub items: Vec<FolderRecord>,
    pub next_cursor: Option<String>,
    pub total_count: Option<i64>,
    pub sort_state: DirectorySortState,
}

#[derive(Clone, Copy)]
pub enum DirectoryTarget {
    Root(i64),
    Folder(i64),
}

fn rule_from_columns(
    order: Option<String>,
    recursive: Option<bool>,
) -> anyhow::Result<Option<DirectorySortRule>> {
    order
        .map(|order| {
            Ok(DirectorySortRule {
                order: DirectorySortOrder::from_db(&order)?,
                recursive: recursive.unwrap_or(false),
            })
        })
        .transpose()
}

impl Database {
    pub fn read_directory_sort_state(
        &self,
        target: DirectoryTarget,
    ) -> anyhow::Result<Option<DirectorySortState>> {
        let transaction = self.connection.unchecked_transaction()?;
        let state = self.directory_sort_state(target)?;
        transaction.commit()?;
        Ok(state)
    }
    pub fn update_root_appearance(
        &self,
        root_id: i64,
        icon: &str,
        color: &str,
    ) -> anyhow::Result<Option<RootRecord>> {
        let transaction = self.connection.unchecked_transaction()?;
        let changed = transaction.execute(
            "UPDATE roots SET icon=?1, color=?2 WHERE id=?3 AND enabled=1 AND pending_delete_at IS NULL",
            (icon, color, root_id),
        )?;
        let record = if changed == 0 {
            None
        } else {
            self.get_root(root_id)?
        };
        transaction.commit()?;
        Ok(record)
    }

    /// Resolve only the target's bounded ancestry; no counts or catalog-wide rule load.
    pub fn directory_sort_state(
        &self,
        target: DirectoryTarget,
    ) -> anyhow::Result<Option<DirectorySortState>> {
        let mut lineage = Vec::new();
        let mut folder_id = None;
        let root_id = match target {
            DirectoryTarget::Root(id) => id,
            DirectoryTarget::Folder(id) => {
                let mut statement = self.connection.prepare_cached(
                    "WITH RECURSIVE ancestry(id,parent_id,root_id,depth,own_revision,subtree_revision) AS (
                        SELECT id,parent_id,root_id,0,directory_sort_revision,directory_sort_subtree_revision
                        FROM folders WHERE id=?1 AND status='active'
                        UNION ALL
                        SELECT f.id,f.parent_id,f.root_id,a.depth+1,f.directory_sort_revision,f.directory_sort_subtree_revision
                        FROM ancestry a JOIN folders f ON f.id=a.parent_id AND f.root_id=a.root_id
                        WHERE f.status='active' AND a.depth < ?2
                    )
                    SELECT a.id,a.parent_id,a.root_id,a.own_revision,a.subtree_revision,r.sort_order,r.recursive
                    FROM ancestry a LEFT JOIN directory_sort_rules r ON r.folder_id=a.id ORDER BY a.depth"
                )?;
                let rows = statement.query_map((id, MAX_DIRECTORY_DEPTH), |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, Option<i64>>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, Option<String>>(5)?,
                        row.get::<_, Option<bool>>(6)?,
                    ))
                })?;
                for row in rows {
                    lineage.push(row?);
                }
                let Some(first) = lineage.first() else {
                    return Ok(None);
                };
                if lineage.last().is_some_and(|entry| entry.1.is_some()) {
                    anyhow::bail!("directory ancestry is incomplete or exceeds depth limit");
                }
                if first.1.is_some() {
                    folder_id = Some(id);
                }
                first.2
            }
        };
        let root = self.connection.query_row(
            "SELECT roots.directory_sort_revision,roots.directory_sort_subtree_revision,r.sort_order,r.recursive
             FROM roots LEFT JOIN directory_sort_rules r ON r.root_id=roots.id
             WHERE roots.id=?1 AND roots.enabled=1 AND roots.pending_delete_at IS NULL",
            [root_id], |row| Ok((row.get::<_, i64>(0)?,row.get::<_, i64>(1)?,row.get::<_, Option<String>>(2)?,row.get::<_, Option<bool>>(3)?)),
        ).optional()?;
        let Some((root_revision, root_subtree_revision, order, recursive)) = root else {
            return Ok(None);
        };
        let root_rule = rule_from_columns(order, recursive)?;
        let mut fingerprint = Sha256::new();
        fingerprint.update(format!(
            "v1:root:{root_id}:{};",
            if folder_id.is_none() {
                root_revision
            } else {
                root_subtree_revision
            }
        ));
        let mut explicit_rule = None;
        let mut effective = None;
        for (depth, (id, parent, _, own_revision, subtree_revision, order, recursive)) in
            lineage.into_iter().enumerate()
        {
            // Sentinel preferences belong to Root, not the sentinel row.
            if parent.is_none() {
                continue;
            }
            fingerprint.update(format!(
                "folder:{id}:{};",
                if depth == 0 {
                    own_revision
                } else {
                    subtree_revision
                }
            ));
            let rule = rule_from_columns(order, recursive)?;
            if depth == 0 {
                explicit_rule = rule.clone();
            }
            if effective.is_none() {
                if let Some(rule) = rule.filter(|rule| {
                    depth == 0 || (rule.recursive && rule.order != DirectorySortOrder::Manual)
                }) {
                    effective = Some((
                        rule.order,
                        DirectorySortSource {
                            root_id,
                            folder_id: Some(id),
                        },
                    ));
                }
            }
        }
        if folder_id.is_none() {
            explicit_rule = root_rule.clone();
        }
        if effective.is_none() {
            if let Some(rule) = root_rule.filter(|rule| {
                folder_id.is_none() || (rule.recursive && rule.order != DirectorySortOrder::Manual)
            }) {
                effective = Some((
                    rule.order,
                    DirectorySortSource {
                        root_id,
                        folder_id: None,
                    },
                ));
            }
        }
        let (effective_order, source) = effective
            .map(|(order, source)| (order, Some(source)))
            .unwrap_or((DirectorySortOrder::NameDesc, None));
        Ok(Some(DirectorySortState {
            root_id,
            folder_id,
            explicit_rule,
            effective_order,
            source,
            revision: hex_encode(&fingerprint.finalize()),
        }))
    }

    /// One rule write plus target counters, independent of descendant count.
    pub fn update_directory_sort(
        &self,
        target: DirectoryTarget,
        rule: Option<DirectorySortRule>,
    ) -> anyhow::Result<Option<DirectorySortMutationResult>> {
        let rule = rule.map(|mut item| {
            if item.order == DirectorySortOrder::Manual {
                item.recursive = false;
            }
            item
        });
        // Reserve the writer before reading the previous rule. A deferred WAL
        // snapshot cannot safely upgrade after a concurrent startup/fsops write.
        let transaction =
            Transaction::new_unchecked(&self.connection, TransactionBehavior::Immediate)?;
        let Some(old) = self.directory_sort_state(target)? else {
            return Ok(None);
        };
        if matches!(target, DirectoryTarget::Folder(_)) && old.folder_id.is_none() {
            return Ok(None);
        }
        // Applying a recursive sort ("全部") overrides any previously pinned
        // descendant folder rules so the entire subtree follows this order.
        let cleared_descendants = if rule.as_ref().is_some_and(|r| r.recursive) {
            match target {
                DirectoryTarget::Root(root_id) => transaction.execute(
                    "DELETE FROM directory_sort_rules
                     WHERE folder_id IN (
                         SELECT id FROM folders
                         WHERE root_id = ?1 AND parent_id IS NOT NULL
                     )",
                    [root_id],
                )?,
                DirectoryTarget::Folder(folder_id) => transaction.execute(
                    "WITH RECURSIVE descendants(id) AS (
                         SELECT id FROM folders WHERE parent_id = ?1
                         UNION ALL
                         SELECT f.id FROM folders f
                         JOIN descendants d ON f.parent_id = d.id
                     )
                     DELETE FROM directory_sort_rules
                     WHERE folder_id IN (SELECT id FROM descendants)",
                    [folder_id],
                )?,
            }
        } else {
            0
        };
        if old.explicit_rule == rule && cleared_descendants == 0 {
            transaction.commit()?;
            return Ok(Some(DirectorySortMutationResult {
                state: old,
                invalidate_descendants: false,
            }));
        }
        let invalidate_descendants = old.explicit_rule.as_ref().is_some_and(|r| r.recursive)
            || rule.as_ref().is_some_and(|r| r.recursive)
            || cleared_descendants > 0;
        let (table, column, id) = match target {
            DirectoryTarget::Root(id) => ("roots", "root_id", id),
            DirectoryTarget::Folder(id) => ("folders", "folder_id", id),
        };
        let was_manual = old
            .explicit_rule
            .as_ref()
            .is_some_and(|r| r.order == DirectorySortOrder::Manual);
        let becomes_manual = rule
            .as_ref()
            .is_some_and(|r| r.order == DirectorySortOrder::Manual);
        if was_manual && !becomes_manual {
            match target {
                DirectoryTarget::Root(root_id) => {
                    transaction.execute(
                        "UPDATE folders
                         SET manual_sort_order = NULL
                         WHERE parent_id IN (
                             SELECT id FROM folders WHERE root_id = ?1 AND parent_id IS NULL
                         ) AND manual_sort_order IS NOT NULL",
                        [root_id],
                    )?;
                }
                DirectoryTarget::Folder(folder_id) => {
                    transaction.execute(
                        "UPDATE folders
                         SET manual_sort_order = NULL
                         WHERE parent_id = ?1 AND manual_sort_order IS NOT NULL",
                        [folder_id],
                    )?;
                }
            }
        }
        if cleared_descendants > 0 {
            match target {
                DirectoryTarget::Root(root_id) => {
                    transaction.execute(
                        "UPDATE folders
                         SET manual_sort_order = NULL
                         WHERE root_id = ?1 AND parent_id IS NOT NULL AND manual_sort_order IS NOT NULL",
                        [root_id],
                    )?;
                }
                DirectoryTarget::Folder(folder_id) => {
                    transaction.execute(
                        "WITH RECURSIVE descendants(id) AS (
                             SELECT id FROM folders WHERE parent_id = ?1
                             UNION ALL
                             SELECT f.id FROM folders f
                             JOIN descendants d ON f.parent_id = d.id
                         )
                         UPDATE folders
                         SET manual_sort_order = NULL
                         WHERE id IN (SELECT id FROM descendants) AND manual_sort_order IS NOT NULL",
                        [folder_id],
                    )?;
                }
            }
        }
        if old.explicit_rule != rule {
            if let Some(rule) = rule {
                transaction.execute(&format!(
                    "INSERT INTO directory_sort_rules({column},sort_order,recursive) VALUES(?1,?2,?3)
                     ON CONFLICT({column}) DO UPDATE SET sort_order=excluded.sort_order,recursive=excluded.recursive"
                ), (id, rule.order.as_str(), rule.recursive))?;
            } else {
                transaction.execute(
                    &format!("DELETE FROM directory_sort_rules WHERE {column}=?1"),
                    [id],
                )?;
            }
        }
        transaction.execute(
            &format!(
                "UPDATE {table} SET directory_sort_revision=directory_sort_revision+1,
             directory_sort_subtree_revision=directory_sort_subtree_revision+?2 WHERE id=?1"
            ),
            (id, i64::from(invalidate_descendants)),
        )?;
        let state = self
            .directory_sort_state(target)?
            .context("directory vanished during preference write")?;
        transaction.commit()?;
        Ok(Some(DirectorySortMutationResult {
            state,
            invalidate_descendants,
        }))
    }

    /// Manually reorder a direct child folder relative to a sibling under `parent_folder_id`.
    /// Persists a `manual` directory sort rule on the owning target (Root for root sentinels,
    /// Folder otherwise) until overridden by an explicit sort change or reset.
    pub fn reorder_folder_children(
        &self,
        parent_folder_id: i64,
        moved_folder_id: i64,
        anchor_folder_id: i64,
        placement: FolderReorderPlacement,
    ) -> Result<DirectorySortMutationResult, FolderReorderError> {
        if moved_folder_id == anchor_folder_id {
            return Err(FolderReorderError::Invalid(
                "moved and anchor folders must differ".into(),
            ));
        }
        let transaction =
            Transaction::new_unchecked(&self.connection, TransactionBehavior::Immediate)?;
        let parent_meta = transaction
            .query_row(
                "SELECT f.root_id, f.parent_id
                 FROM folders f
                 JOIN roots r ON r.id = f.root_id AND r.enabled = 1 AND r.pending_delete_at IS NULL
                 WHERE f.id = ?1 AND f.status = 'active'",
                [parent_folder_id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<i64>>(1)?)),
            )
            .optional()?;
        let Some((root_id, parent_of_parent)) = parent_meta else {
            return Err(FolderReorderError::NotFound(format!(
                "folder not found: {parent_folder_id}"
            )));
        };
        let target = if parent_of_parent.is_none() {
            DirectoryTarget::Root(root_id)
        } else {
            DirectoryTarget::Folder(parent_folder_id)
        };
        let old = self
            .directory_sort_state(target)?
            .ok_or_else(|| FolderReorderError::NotFound("directory not found".into()))?;
        let order_sql = match old.effective_order {
            DirectorySortOrder::NameAsc => {
                "SELECT id FROM folders WHERE parent_id = ?1 AND status = 'active'
                 ORDER BY name_sort_key ASC, id ASC"
            }
            DirectorySortOrder::NameDesc => {
                "SELECT id FROM folders WHERE parent_id = ?1 AND status = 'active'
                 ORDER BY name_sort_key DESC, id DESC"
            }
            DirectorySortOrder::Manual => {
                "SELECT id FROM folders WHERE parent_id = ?1 AND status = 'active'
                 ORDER BY CASE WHEN manual_sort_order IS NULL THEN 1 ELSE 0 END ASC,
                          COALESCE(manual_sort_order, 0) ASC,
                          name_sort_key DESC,
                          id DESC"
            }
        };
        let mut child_ids = {
            let mut stmt = transaction.prepare(order_sql)?;
            let rows = stmt.query_map([parent_folder_id], |row| row.get::<_, i64>(0))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let Some(moved_pos) = child_ids.iter().position(|id| *id == moved_folder_id) else {
            return Err(FolderReorderError::Invalid(
                "moved folder is not an active direct child of the parent folder".into(),
            ));
        };
        if !child_ids.contains(&anchor_folder_id) {
            return Err(FolderReorderError::Invalid(
                "anchor folder is not an active direct child of the parent folder".into(),
            ));
        }
        child_ids.remove(moved_pos);
        let anchor_idx = child_ids
            .iter()
            .position(|id| *id == anchor_folder_id)
            .ok_or_else(|| FolderReorderError::Invalid("anchor folder vanished".into()))?;
        let insert_idx = match placement {
            FolderReorderPlacement::Before => anchor_idx,
            FolderReorderPlacement::After => anchor_idx + 1,
        };
        child_ids.insert(insert_idx, moved_folder_id);
        {
            let mut update_stmt = transaction
                .prepare_cached("UPDATE folders SET manual_sort_order = ?1 WHERE id = ?2")?;
            for (idx, child_id) in child_ids.iter().enumerate() {
                update_stmt.execute(((idx as i64) + 1, *child_id))?;
            }
        }
        let invalidate_descendants = old.explicit_rule.as_ref().is_some_and(|r| r.recursive);
        let (table, column, id) = match target {
            DirectoryTarget::Root(id) => ("roots", "root_id", id),
            DirectoryTarget::Folder(id) => ("folders", "folder_id", id),
        };
        transaction.execute(
            &format!(
                "INSERT INTO directory_sort_rules({column},sort_order,recursive) VALUES(?1,'manual',0)
                 ON CONFLICT({column}) DO UPDATE SET sort_order='manual',recursive=0"
            ),
            [id],
        )?;
        transaction.execute(
            &format!(
                "UPDATE {table} SET directory_sort_revision=directory_sort_revision+1,
                 directory_sort_subtree_revision=directory_sort_subtree_revision+?2 WHERE id=?1"
            ),
            (id, i64::from(invalidate_descendants)),
        )?;
        let state = self
            .directory_sort_state(target)?
            .context("directory vanished during reorder write")?;
        transaction.commit()?;
        Ok(DirectorySortMutationResult {
            state,
            invalidate_descendants,
        })
    }

    /// Direct PK lookup for leaf folders with no active children: avoids the recursive CTE.
    fn leaf_folder_counts(
        &self,
        root_id: i64,
        ids: &[i64],
    ) -> anyhow::Result<HashMap<i64, (i64, i64)>> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let placeholders = std::iter::repeat_n("?", ids.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT folder_id, media_count, file_count FROM folder_file_counts WHERE root_id = ?1 AND folder_id IN ({placeholders})"
        );
        let mut statement = self.connection.prepare(&sql)?;
        let params = std::iter::once(root_id).chain(ids.iter().copied());
        let rows = statement.query_map(params_from_iter(params), |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        let counts = rows
            .map(|row| row.map(|(id, media, files)| (id, (media, files))))
            .collect::<Result<_, _>>()
            .map_err(anyhow::Error::from)?;
        Ok(counts)
    }

    /// Bounded page-seeded traversal for branch folders with O(non-empty) bottom-up fallback.
    fn page_folder_counts(
        &self,
        root_id: i64,
        ids: &[i64],
    ) -> anyhow::Result<HashMap<i64, (i64, i64, i64)>> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let direct_children = self.direct_child_folder_counts(ids)?;
        if let Some(cached) = self.cached_root_subtree_file_counts(root_id)? {
            return Ok(ids
                .iter()
                .map(|&id| {
                    let totals = cached.get(id).unwrap_or_default();
                    let children = direct_children.get(&id).copied().unwrap_or(0);
                    (id, (totals.media_count, totals.file_count, children))
                })
                .collect());
        }
        if !self.root_has_nonzero_file_counts(root_id)? {
            return Ok(ids
                .iter()
                .map(|&id| (id, (0, 0, direct_children.get(&id).copied().unwrap_or(0))))
                .collect());
        }
        const TOP_DOWN_CAP: usize = 1025;
        let seeds = std::iter::repeat_n("(?)", ids.len())
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "WITH RECURSIVE page_roots(id) AS (VALUES {seeds}), scope(owner, id) AS (
                SELECT id, id FROM page_roots
                UNION ALL
                SELECT scope.owner, child.id
                FROM scope
                JOIN folders child ON child.parent_id = scope.id AND child.status = 'active'
            )
            SELECT scope.owner, COALESCE(counts.media_count, 0), COALESCE(counts.file_count, 0)
            FROM scope
            LEFT JOIN folder_file_counts counts
              ON counts.root_id = ? AND counts.folder_id = scope.id
            LIMIT {TOP_DOWN_CAP}"
        );
        let mut statement = self.connection.prepare(&sql)?;
        let params = ids.iter().copied().chain(std::iter::once(root_id));
        let rows = statement.query_map(params_from_iter(params), |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        let mut visited = 0usize;
        let mut file_totals: HashMap<i64, (i64, i64)> = HashMap::new();
        for row in rows {
            let (owner, media, files) = row?;
            visited += 1;
            let entry = file_totals.entry(owner).or_insert((0, 0));
            entry.0 += media;
            entry.1 += files;
        }
        #[cfg(test)]
        trace_directory_statement(&statement, "page-counts");
        drop(statement);

        let counts = if visited < TOP_DOWN_CAP {
            ids.iter()
                .map(|&id| {
                    let (media, files) = file_totals.get(&id).copied().unwrap_or((0, 0));
                    let children = direct_children.get(&id).copied().unwrap_or(0);
                    (id, (media, files, children))
                })
                .collect()
        } else {
            let bottom_up = self.root_subtree_file_counts_bottom_up(root_id)?;
            ids.iter()
                .map(|&id| {
                    let totals = bottom_up.get(id).unwrap_or_default();
                    let children = direct_children.get(&id).copied().unwrap_or(0);
                    (id, (totals.media_count, totals.file_count, children))
                })
                .collect()
        };
        Ok(counts)
    }

    pub fn list_folder_children_page(
        &self,
        folder_id: i64,
        limit: i64,
        cursor: Option<String>,
        include_descendants: bool,
    ) -> anyhow::Result<FolderChildrenPage> {
        // Keep the effective rule, page and exact counts in one WAL read snapshot.
        let transaction = self.connection.unchecked_transaction()?;
        let sort_state = self
            .directory_sort_state(DirectoryTarget::Folder(folder_id))?
            .context("folder not found")?;
        let limit = limit.clamp(1, 500);
        let query_order =
            if include_descendants && sort_state.effective_order == DirectorySortOrder::Manual {
                DirectorySortOrder::NameDesc
            } else {
                sort_state.effective_order
            };
        let cursor_prefix = format!(
            "v2:folder:{folder_id}:{}:{}:{}:",
            u8::from(include_descendants),
            query_order.as_str(),
            sort_state.revision
        );
        let (mut folders, next_cursor) = if query_order == DirectorySortOrder::Manual {
            let cursor = cursor
                .as_deref()
                .map(|cursor| decode_manual_directory_cursor(cursor, &cursor_prefix))
                .transpose()?;
            let sql = manual_folder_children_sql(cursor.is_some());
            let cursor_sort_key = cursor.as_ref().map(|c| natural_sort_key(&c.name));
            let mut statement = self.connection.prepare(&sql)?;
            let rows = if let Some(c) = cursor.as_ref() {
                let is_null = i64::from(c.manual_order.is_none());
                let ord = c.manual_order.unwrap_or(0);
                statement.query_map(
                    rusqlite::params![
                        folder_id,
                        cursor_sort_key.as_deref(),
                        c.id,
                        limit + 1,
                        is_null,
                        ord
                    ],
                    map_folder_row_with_manual,
                )?
            } else {
                statement.query_map(
                    rusqlite::params![folder_id, limit + 1],
                    map_folder_row_with_manual,
                )?
            };
            let mut records = rows.collect::<Result<Vec<_>, _>>()?;
            #[cfg(test)]
            trace_directory_statement(&statement, "page-items");
            drop(statement);
            let next_cursor = if records.len() > limit as usize {
                records.pop();
                records.last().map(|(folder, manual_order)| {
                    let order_token = manual_order
                        .map(|v| v.to_string())
                        .unwrap_or_else(|| "null".to_string());
                    format!(
                        "{cursor_prefix}{order_token}:{}:{}",
                        folder.id,
                        hex_encode(folder.name.as_bytes())
                    )
                })
            } else {
                None
            };
            let items = records.into_iter().map(|(folder, _)| folder).collect();
            (items, next_cursor)
        } else {
            let cursor = cursor
                .as_deref()
                .map(|cursor| decode_directory_cursor(cursor, &cursor_prefix))
                .transpose()?;
            let sql = folder_children_sql(query_order, cursor.is_some(), include_descendants);
            let cursor_sort_key = cursor.as_ref().map(|c| natural_sort_key(&c.name));
            let mut statement = self.connection.prepare(&sql)?;
            let rows = statement.query_map(
                rusqlite::params![
                    folder_id,
                    cursor_sort_key.as_deref(),
                    cursor.as_ref().map(|c| c.id),
                    limit + 1
                ],
                |row| {
                    Ok(FolderRecord {
                        id: row.get(0)?,
                        root_id: row.get(1)?,
                        parent_id: row.get(2)?,
                        name: row.get(3)?,
                        status: row.get(4)?,
                        has_children: row.get(5)?,
                        child_folder_count: 0,
                        icon: row.get(6)?,
                        color: row.get(7)?,
                        media_count: 0,
                        file_count: 0,
                    })
                },
            )?;
            let mut folders = rows.collect::<Result<Vec<_>, _>>()?;
            #[cfg(test)]
            trace_directory_statement(&statement, "page-items");
            drop(statement);
            let next_cursor = if folders.len() > limit as usize {
                folders.pop();
                folders.last().map(|folder| {
                    format!(
                        "{cursor_prefix}{}:{}",
                        folder.id,
                        hex_encode(folder.name.as_bytes())
                    )
                })
            } else {
                None
            };
            (folders, next_cursor)
        };
        let mut leaf_ids = Vec::new();
        let mut branch_ids = Vec::new();
        for folder in &folders {
            if folder.has_children {
                branch_ids.push(folder.id);
            } else {
                leaf_ids.push(folder.id);
            }
        }
        let leaf_counts = if let Some(first) = folders.first() {
            self.leaf_folder_counts(first.root_id, &leaf_ids)?
        } else {
            HashMap::new()
        };
        let branch_counts = if let Some(first) = folders.first() {
            self.page_folder_counts(first.root_id, &branch_ids)?
        } else {
            HashMap::new()
        };
        for folder in &mut folders {
            if folder.has_children {
                (
                    folder.media_count,
                    folder.file_count,
                    folder.child_folder_count,
                ) = branch_counts.get(&folder.id).copied().unwrap_or((0, 0, 0));
            } else {
                (folder.media_count, folder.file_count) =
                    leaf_counts.get(&folder.id).copied().unwrap_or((0, 0));
                folder.child_folder_count = 0;
            }
        }
        transaction.commit()?;
        Ok(FolderChildrenPage {
            items: folders,
            next_cursor,
            total_count: None,
            sort_state,
        })
    }
}

#[cfg(test)]
pub(super) fn page_folder_counts_sql(count: usize) -> String {
    let seeds = std::iter::repeat_n("(?)", count)
        .collect::<Vec<_>>()
        .join(",");
    format!("WITH RECURSIVE page_roots(id) AS (VALUES {seeds}), scope(owner,id,depth) AS (
        SELECT id,id,0 FROM page_roots
        UNION ALL SELECT scope.owner, child.id, scope.depth + 1 FROM scope JOIN folders child ON child.parent_id=scope.id AND child.status='active'
    )
    SELECT scope.owner,COALESCE(SUM(counts.media_count),0),COALESCE(SUM(counts.file_count),0),SUM(CASE WHEN scope.depth = 1 THEN 1 ELSE 0 END)
    FROM scope LEFT JOIN folder_file_counts counts ON counts.folder_id=scope.id
    GROUP BY scope.owner")
}

pub(super) fn folder_children_sql(
    order: DirectorySortOrder,
    has_cursor: bool,
    descendants: bool,
) -> String {
    let direction = if order == DirectorySortOrder::NameDesc {
        "DESC"
    } else {
        "ASC"
    };
    let comparison = if order == DirectorySortOrder::NameDesc {
        "<"
    } else {
        ">"
    };
    let cursor_clause = if has_cursor {
        format!("AND (folders.name_sort_key, folders.id) {comparison} (?2, ?3)")
    } else {
        String::new()
    };
    let (cte, from, parent) = if descendants {
        (
            "WITH RECURSIVE descendants(id) AS (SELECT id FROM folders WHERE parent_id=?1 AND status='active'
           UNION ALL SELECT f.id FROM descendants d JOIN folders f ON f.parent_id=d.id AND f.status='active')",
            "descendants d CROSS JOIN folders ON folders.id=d.id",
            "",
        )
    } else {
        ("", "folders", "AND folders.parent_id=?1")
    };
    format!("{cte}
        SELECT folders.id,folders.root_id,folders.parent_id,folders.name,folders.status,
          EXISTS(SELECT 1 FROM folders child WHERE child.parent_id=folders.id AND child.status='active'),folders.icon,folders.color
        FROM {from} JOIN roots ON roots.id=folders.root_id AND roots.enabled=1 AND roots.pending_delete_at IS NULL
        WHERE folders.status='active' {parent} {cursor_clause}
        ORDER BY folders.name_sort_key {direction}, folders.id {direction} LIMIT ?4")
}

fn decode_directory_cursor(cursor: &str, prefix: &str) -> anyhow::Result<FolderCursor> {
    let suffix = cursor
        .strip_prefix(prefix)
        .context("invalid folder cursor: parent or sort revision changed")?;
    let (id, name) = suffix.split_once(':').context("invalid folder cursor")?;
    let id = id.parse::<i64>().context("invalid folder cursor")?;
    let name = hex_decode_to_string(name).map_err(|_| anyhow::anyhow!("invalid folder cursor"))?;
    Ok(FolderCursor { name, id })
}

struct ManualFolderCursor {
    manual_order: Option<i64>,
    id: i64,
    name: String,
}

fn decode_manual_directory_cursor(
    cursor: &str,
    prefix: &str,
) -> anyhow::Result<ManualFolderCursor> {
    let suffix = cursor
        .strip_prefix(prefix)
        .context("invalid folder cursor: parent or sort revision changed")?;
    let (order_token, rest) = suffix.split_once(':').context("invalid folder cursor")?;
    let manual_order = if order_token == "null" {
        None
    } else {
        Some(
            order_token
                .parse::<i64>()
                .context("invalid folder cursor")?,
        )
    };
    let (id, name) = rest.split_once(':').context("invalid folder cursor")?;
    let id = id.parse::<i64>().context("invalid folder cursor")?;
    let name = hex_decode_to_string(name).map_err(|_| anyhow::anyhow!("invalid folder cursor"))?;
    Ok(ManualFolderCursor {
        manual_order,
        id,
        name,
    })
}

fn map_folder_row_with_manual(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<(FolderRecord, Option<i64>)> {
    Ok((
        FolderRecord {
            id: row.get(0)?,
            root_id: row.get(1)?,
            parent_id: row.get(2)?,
            name: row.get(3)?,
            status: row.get(4)?,
            has_children: row.get(5)?,
            child_folder_count: 0,
            icon: row.get(6)?,
            color: row.get(7)?,
            media_count: 0,
            file_count: 0,
        },
        row.get(8)?,
    ))
}

fn manual_folder_children_sql(has_cursor: bool) -> String {
    if has_cursor {
        "SELECT folders.id,folders.root_id,folders.parent_id,folders.name,folders.status,
           EXISTS(SELECT 1 FROM folders child WHERE child.parent_id=folders.id AND child.status='active'),folders.icon,folders.color,folders.manual_sort_order
         FROM folders JOIN roots ON roots.id=folders.root_id AND roots.enabled=1 AND roots.pending_delete_at IS NULL
         WHERE folders.status='active' AND folders.parent_id=?1
           AND (
             (CASE WHEN folders.manual_sort_order IS NULL THEN 1 ELSE 0 END) > ?5
             OR (
               (CASE WHEN folders.manual_sort_order IS NULL THEN 1 ELSE 0 END) = ?5
               AND (
                 COALESCE(folders.manual_sort_order, 0) > ?6
                 OR (
                   COALESCE(folders.manual_sort_order, 0) = ?6
                   AND (folders.name_sort_key, folders.id) < (?2, ?3)
                 )
               )
             )
           )
         ORDER BY CASE WHEN folders.manual_sort_order IS NULL THEN 1 ELSE 0 END ASC, COALESCE(folders.manual_sort_order, 0) ASC, folders.name_sort_key DESC, folders.id DESC LIMIT ?4"
            .to_string()
    } else {
        "SELECT folders.id,folders.root_id,folders.parent_id,folders.name,folders.status,
           EXISTS(SELECT 1 FROM folders child WHERE child.parent_id=folders.id AND child.status='active'),folders.icon,folders.color,folders.manual_sort_order
         FROM folders JOIN roots ON roots.id=folders.root_id AND roots.enabled=1 AND roots.pending_delete_at IS NULL
         WHERE folders.status='active' AND folders.parent_id=?1
         ORDER BY CASE WHEN folders.manual_sort_order IS NULL THEN 1 ELSE 0 END ASC, COALESCE(folders.manual_sort_order, 0) ASC, folders.name_sort_key DESC, folders.id DESC LIMIT ?2"
            .to_string()
    }
}

#[cfg(test)]
fn trace_directory_statement(statement: &rusqlite::Statement<'_>, phase: &str) {
    if std::env::var_os("MANGOO_DIRECTORY_BENCH_TRACE").is_some() {
        use rusqlite::StatementStatus;
        println!(
            "directory-statement phase={phase} vm_steps={} fullscan_steps={} sorts={}",
            statement.get_status(StatementStatus::VmStep),
            statement.get_status(StatementStatus::FullscanStep),
            statement.get_status(StatementStatus::Sort)
        );
    }
}
