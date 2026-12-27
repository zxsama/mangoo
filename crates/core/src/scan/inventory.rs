use super::{EntryInfo, FIRST_PAGE_FILES};
use crate::db::natural_sort_key;
use rusqlite::{params, Connection};
use std::collections::BTreeMap;
use std::ops::Range;

pub(super) const MAX_STAGED_FILES: usize = 32_768;
const BOOKMARK_STEP: usize = 128;
type Key = (String, usize);

fn original_name(sort_key: &str) -> &str {
    sort_key
        .rsplit_once('\0')
        .map(|(_, name)| name)
        .unwrap_or(sort_key)
}

#[derive(Default)]
pub(super) struct OrderedFiles {
    pub entries: BTreeMap<Key, Option<EntryInfo>>,
    pub truncated: bool,
    pub incomplete_times: bool,
    spill: Option<Connection>,
    last_published: Option<Key>,
    has_jumps: bool,
}

impl OrderedFiles {
    pub fn stage(&mut self, key: Key, entry: Option<EntryInfo>, cold: bool, network: bool) {
        let key = (natural_sort_key(&key.0), key.1);
        self.incomplete_times |= entry.is_none();
        if let Some(db) = &self.spill {
            if insert(db, &key, entry.as_ref()).is_err() {
                // Temporary storage is optional. On exhaustion reread the tree.
                self.spill = None;
                self.truncated = true;
            }
            return;
        }
        if self.truncated {
            if self
                .entries
                .last_key_value()
                .is_none_or(|(last, _)| &key >= last)
            {
                return;
            }
            self.entries.pop_last();
        }
        self.entries.insert(key, entry);
        if self.entries.len() > MAX_STAGED_FILES {
            if network {
                if let Ok(db) = self.spill_to_disk() {
                    self.spill = Some(db);
                    self.entries.clear();
                    return;
                }
            }
            self.truncated = true;
            let keep = if cold { FIRST_PAGE_FILES } else { 0 };
            self.entries = std::mem::take(&mut self.entries)
                .into_iter()
                .take(keep)
                .collect();
        }
    }

    fn spill_to_disk(&self) -> rusqlite::Result<Connection> {
        // SQLite's empty filename creates a private temporary file, deleted on close.
        // This connection never opens the catalog or participates in its WAL.
        let db = Connection::open("")?;
        db.execute_batch(
            "PRAGMA cache_size=-24576;
             PRAGMA journal_mode=OFF;
             CREATE TABLE inventory (
                 name TEXT, directory INTEGER, identity TEXT, size INTEGER, mtime INTEGER,
                 ctime INTEGER, stamp BLOB, PRIMARY KEY(name, directory)
             ) WITHOUT ROWID;
             CREATE TABLE jumped (
                 name TEXT, directory INTEGER, PRIMARY KEY(name, directory)
             ) WITHOUT ROWID;
             BEGIN",
        )?;
        for (key, entry) in &self.entries {
            insert(&db, key, entry.as_ref())?;
        }
        Ok(db)
    }

    pub fn can_prioritize(&self) -> bool {
        self.spill.is_some()
    }

    #[cfg(test)]
    pub fn staged_keys(&self) -> impl Iterator<Item = (&str, usize)> {
        self.entries
            .keys()
            .map(|(sort_key, dir)| (original_name(sort_key), *dir))
    }

    pub fn publish(
        &mut self,
        mut request: impl FnMut(&mut InventoryLookup<'_>) -> rusqlite::Result<Vec<Range<usize>>>,
        mut accept: impl FnMut(usize, &str, usize, Option<EntryInfo>) -> anyhow::Result<bool>,
    ) -> anyhow::Result<i64> {
        let mut count = 0;
        if let Some(db) = &self.spill {
            let mut lookup = InventoryLookup {
                db,
                bookmarks: Vec::new(),
            };
            let mut statement = db.prepare(
                "SELECT name, directory, identity, size, mtime, ctime, stamp
                 FROM inventory ORDER BY name, directory",
            )?;
            // One byte per rank at most. Retain full keys on temporary disk
            // only for matching against a directory reread after watch changes.
            let mut jumped = Vec::<bool>::new();
            let mut record_jump = db.prepare("INSERT INTO jumped VALUES(?1, ?2)")?;
            let mut rows = statement.query([])?;
            let mut position = 0;
            while let Some(row) = rows.next()? {
                if position >= FIRST_PAGE_FILES && position % 64 == 0 {
                    for range in request(&mut lookup)? {
                        if range.end <= position {
                            continue;
                        }
                        if range.end > jumped.len() {
                            jumped.resize(range.end, false);
                        }
                        for (rank, key, entry) in requested_rows(&lookup, range, position)? {
                            if jumped[rank] {
                                continue;
                            }
                            if !accept(rank, original_name(&key.0), key.1, entry)? {
                                return Ok(count);
                            }
                            record_jump.execute(key)?;
                            self.has_jumps = true;
                            jumped[rank] = true;
                            count += 1;
                        }
                    }
                }
                let key: Key = (row.get(0)?, row.get(1)?);
                if !jumped.get(position).copied().unwrap_or(false) {
                    if !accept(position, original_name(&key.0), key.1, read_entry(row)?)? {
                        break;
                    }
                    count += 1;
                }
                self.last_published = Some(key);
                position += 1;
            }
        } else {
            for ((name, dir), entry) in &mut self.entries {
                if !accept(count as usize, original_name(name), *dir, entry.take())? {
                    break;
                }
                self.last_published = Some((name.clone(), *dir));
                count += 1;
            }
        }
        Ok(count)
    }

    // On watch invalidation, skip only entries actually published. A newly
    // added file may sort before the last published name.
    pub fn was_published(&self, key: Key) -> rusqlite::Result<bool> {
        let key = (natural_sort_key(&key.0), key.1);
        let in_prefix = self
            .last_published
            .as_ref()
            .is_some_and(|last| &key <= last);
        if !in_prefix && !self.has_jumps {
            return Ok(false);
        }
        if let Some(db) = &self.spill {
            return db
                .prepare_cached(if in_prefix {
                    "SELECT EXISTS(SELECT 1 FROM inventory WHERE name=?1 AND directory=?2)"
                } else {
                    "SELECT EXISTS(SELECT 1 FROM jumped WHERE name=?1 AND directory=?2)"
                })?
                .query_row(key, |row| row.get(0));
        }
        Ok(self.entries.contains_key(&key))
    }
}

fn read_entry(row: &rusqlite::Row<'_>) -> rusqlite::Result<Option<EntryInfo>> {
    Ok(match row.get(2)? {
        Some(identity) => Some(EntryInfo {
            identity,
            size: row.get(3)?,
            mtime: row.get(4)?,
            ctime: row.get(5)?,
            stamp: row.get(6)?,
        }),
        None => None,
    })
}

pub(super) struct InventoryKeys {
    pub times: Vec<i64>,
    pub name_starts: Vec<u32>,
    pub directories: Vec<u32>,
}

pub(super) struct InventoryLookup<'a> {
    db: &'a Connection,
    bookmarks: Vec<Key>,
}

impl InventoryLookup<'_> {
    // A time-sorted viewport can touch many distant name ranks. Sample the
    // primary key while reading times so each seek skips fewer than 128 rows.
    pub fn load_keys(&mut self) -> rusqlite::Result<InventoryKeys> {
        let mut statement = self
            .db
            .prepare("SELECT name, directory, mtime FROM inventory ORDER BY name, directory")?;
        let mut rows = statement.query([])?;
        let mut times = Vec::new();
        let mut name_starts = Vec::new();
        let mut directories = Vec::new();
        let mut last = Vec::new();
        let mut first = 0;
        while let Some(row) = rows.next()? {
            let rusqlite::types::ValueRef::Text(name) = row.get_ref(0)? else {
                return Err(rusqlite::Error::InvalidQuery);
            };
            if name != last {
                first = times.len() as u32;
                last.clear();
                last.extend_from_slice(name);
            }
            if times.len() % BOOKMARK_STEP == 0 {
                self.bookmarks.push((row.get(0)?, row.get(1)?));
            }
            name_starts.push(first);
            directories.push(row.get(1)?);
            times.push(row.get(2)?);
        }
        Ok(InventoryKeys {
            times,
            name_starts,
            directories,
        })
    }

    fn key_at(&self, rank: usize) -> rusqlite::Result<Key> {
        if let Some((name, dir)) = self.bookmarks.get(rank / BOOKMARK_STEP) {
            return self
                .db
                .prepare_cached(
                    "SELECT name,directory FROM inventory WHERE (name,directory) >= (?1,?2)
                 ORDER BY name,directory LIMIT 1 OFFSET ?3",
                )?
                .query_row((name, dir, rank % BOOKMARK_STEP), |r| {
                    Ok((r.get(0)?, r.get(1)?))
                });
        }
        self.db
            .prepare_cached(
                "SELECT name,directory FROM inventory ORDER BY name,directory LIMIT 1 OFFSET ?1",
            )?
            .query_row([rank], |r| Ok((r.get(0)?, r.get(1)?)))
    }
}

// Until the second order is built, publish name ties in inventory order.
// Afterwards the worker can seek directly to any requested physical rank.
fn requested_rows(
    lookup: &InventoryLookup<'_>,
    range: Range<usize>,
    position: usize,
) -> rusqlite::Result<Vec<(usize, Key, Option<EntryInfo>)>> {
    let db = lookup.db;
    let (name, dir) = lookup.key_at(range.start)?;
    let earlier: usize = if lookup.bookmarks.is_empty() {
        db.prepare_cached("SELECT COUNT(*) FROM inventory WHERE name=?1 AND directory<?2")?
            .query_row((&name, dir), |r| r.get(0))?
    } else {
        0
    };
    let first_dir = if earlier == 0 { dir } else { 0 };
    let group_start = range.start - earlier;
    let start = group_start.max(position);
    if range.end - start > 4096 {
        // An exceptionally large tie group stays on the sequential path.
        return Ok(Vec::new());
    }
    let mut statement = db.prepare_cached(
        "SELECT name, directory, identity, size, mtime, ctime, stamp FROM inventory
         WHERE (name,directory) >= (?1,?2) ORDER BY name, directory LIMIT ?3 OFFSET ?4",
    )?;
    let mut rows = statement.query((&name, first_dir, range.end - start, start - group_start))?;
    let mut requested = Vec::with_capacity(range.end - start);
    while let Some(row) = rows.next()? {
        requested.push((
            start + requested.len(),
            (row.get(0)?, row.get(1)?),
            read_entry(row)?,
        ));
    }
    Ok(requested)
}

fn insert(db: &Connection, (name, dir): &Key, entry: Option<&EntryInfo>) -> rusqlite::Result<()> {
    db.prepare_cached("INSERT INTO inventory VALUES(?1,?2,?3,?4,?5,?6,?7)")?
        .execute(params![
            name,
            dir,
            entry.map(|e| &e.identity),
            entry.map(|e| e.size),
            entry.map(|e| e.mtime),
            entry.and_then(|e| e.ctime),
            entry.map(|e| &e.stamp)
        ])?;
    Ok(())
}
