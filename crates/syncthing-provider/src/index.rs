use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime};

use anyhow::{ensure, Result};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::store::{check_directory, class, file_name, inspect, namespace, Store};

// Arrival order is local. A late file must appear after the last acknowledged
// cursor even when its name sorts before every previously received object.
pub struct Index {
    db: Connection,
    generation: String,
    scanned: HashMap<PathBuf, (SystemTime, Instant)>,
}

impl Index {
    pub fn open(store: &Store) -> Result<Self> {
        let db = Connection::open(store.state.join("arrivals.sqlite"))?;
        db.execute_batch("PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS identity(id INTEGER PRIMARY KEY CHECK(id=1),generation TEXT NOT NULL);
            INSERT OR IGNORE INTO identity VALUES(1,lower(hex(randomblob(16))));
            CREATE TABLE IF NOT EXISTS arrivals(seq INTEGER PRIMARY KEY AUTOINCREMENT,
                library TEXT NOT NULL, bucket TEXT NOT NULL, name TEXT NOT NULL,
                object_key TEXT NOT NULL, bytes INTEGER NOT NULL, digest TEXT NOT NULL,
                UNIQUE(library,bucket,name));
            CREATE INDEX IF NOT EXISTS library_seq ON arrivals(library,seq);
            CREATE INDEX IF NOT EXISTS catalog_seq ON arrivals(seq) WHERE bucket='catalog';")?;
        let generation = db.query_row("SELECT generation FROM identity WHERE id=1", [], |row| {
            row.get(0)
        })?;
        Ok(Self {
            db,
            generation,
            scanned: HashMap::new(),
        })
    }

    fn collect(&mut self, store: &Store, library: &str, bucket: &str) -> Result<()> {
        let parent = store.root.join(library);
        let dir = parent.join(bucket);
        if parent.try_exists()? {
            check_directory(&parent)?;
        }
        if !dir.try_exists()? {
            self.scanned.remove(&dir);
            self.db.execute(
                "DELETE FROM arrivals WHERE library=?1 AND bucket=?2",
                [library, bucket],
            )?;
            return Ok(());
        }
        check_directory(&dir)?;
        let modified = fs::metadata(&dir)?.modified()?;
        if self
            .scanned
            .get(&dir)
            .is_some_and(|(date, at)| *date == modified && at.elapsed() < Duration::from_secs(30))
        {
            return Ok(());
        }
        let tx = self.db.transaction()?;
        let mut old = tx
            .prepare("SELECT name FROM arrivals WHERE library=?1 AND bucket=?2")?
            .query_map([library, bucket], |row| row.get(0))?
            .collect::<Result<HashSet<String>, _>>()?;
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Some(hash) = name.strip_suffix(".mgo") else {
                continue;
            };
            if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) || old.remove(&name)
            {
                continue;
            }
            let meta = inspect(&entry.path())?;
            ensure!(
                file_name(&meta.key) == name && class(&meta.key) == bucket,
                "misplaced sync object"
            );
            tx.prepare_cached("INSERT INTO arrivals(library,bucket,name,object_key,bytes,digest) VALUES(?1,?2,?3,?4,?5,?6)")?
                .execute(params![library,bucket,name,meta.key,meta.size,mangoo_provider_wire::hex(&meta.hash)])?;
        }
        for name in old {
            tx.prepare_cached("DELETE FROM arrivals WHERE library=?1 AND bucket=?2 AND name=?3")?
                .execute([library, bucket, &name])?;
        }
        tx.commit()?;
        self.scanned.insert(dir, (modified, Instant::now()));
        Ok(())
    }

    fn refresh(&mut self, store: &Store, scope: &str) -> Result<()> {
        store.check()?;
        if scope == "root" {
            let mut libraries = self
                .db
                .prepare("SELECT DISTINCT library FROM arrivals WHERE bucket='catalog'")?
                .query_map([], |row| row.get(0))?
                .collect::<Result<HashSet<String>, _>>()?;
            for entry in fs::read_dir(&store.root)? {
                let name = entry?.file_name().to_string_lossy().into_owned();
                if namespace(&name).is_ok() {
                    libraries.insert(name);
                }
            }
            for id in libraries {
                self.collect(store, &id, "catalog")?;
            }
        } else {
            for bucket in ["catalog", "changes", "content"] {
                self.collect(store, scope, bucket)?;
            }
        }
        Ok(())
    }

    pub fn delta(&mut self, store: &Store, request: &Value) -> Result<Value> {
        let scope = match request["scope"]["kind"].as_str() {
            Some("root") => "root",
            Some("library") => {
                namespace(request["scope"]["namespace"].as_str().unwrap_or_default())?
            }
            _ => anyhow::bail!("invalid listing scope"),
        };
        let prefix = format!("{}:{scope}:", self.generation);
        let start = match request["pageToken"]
            .as_str()
            .or_else(|| request["cursor"].as_str())
        {
            None => 0,
            Some(token) => token
                .strip_prefix(&prefix)
                .and_then(|v| v.parse::<i64>().ok())
                .filter(|n| *n >= 0)
                .ok_or_else(|| anyhow::anyhow!("cursor-reset"))?,
        };
        if request["pageToken"].is_null() {
            self.refresh(store, scope)?;
        }
        let limit = request["limit"].as_u64().unwrap_or(100).clamp(1, 100) as usize;
        let query = if scope == "root" {
            "SELECT seq,library||'/'||object_key,bytes,digest FROM arrivals WHERE bucket='catalog' AND seq>?1 ORDER BY seq LIMIT ?2"
        } else {
            "SELECT seq,object_key,bytes,digest FROM arrivals WHERE library=?3 AND seq>?1 ORDER BY seq LIMIT ?2"
        };
        let mut stmt = self.db.prepare_cached(query)?;
        let mut rows = if scope == "root" {
            stmt.query(params![start, limit + 1])?
        } else {
            stmt.query(params![start, limit + 1, scope])?
        };
        let mut items = Vec::new();
        let mut last = start;
        let mut more = false;
        while let Some(row) = rows.next()? {
            if items.len() == limit {
                more = true;
                break;
            }
            last = row.get(0)?;
            let digest: String = row.get(3)?;
            items.push(json!({"key": row.get::<_,String>(1)?,"size":row.get::<_,u64>(2)?,"sha256":digest,"etag":digest}));
        }
        let token = format!("{prefix}{last}");
        Ok(
            json!({"objects":items, "pageToken":more.then_some(&token),"completedCursor":(!more).then_some(&token)}),
        )
    }
}
