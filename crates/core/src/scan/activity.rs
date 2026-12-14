use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::broadcast;

#[derive(Clone, Default)]
pub(crate) struct BrowseActivity {
    roots: Arc<Mutex<HashMap<i64, RootActivity>>>,
    thumbnail_ready: Arc<OnceLock<broadcast::Sender<i64>>>,
}

#[derive(Default)]
struct RootActivity {
    revision: u64,
    inventory: Option<Inventory>,
    watch: Option<WatchCoverage>,
}

#[derive(Default)]
struct WatchCoverage {
    whole_root: bool,
    scopes: HashSet<i64>,
}

struct Inventory {
    scope: i64,
    whole_root: bool,
    counting: bool,
    invalidated: bool,
    watched_paths: HashSet<PathBuf>,
    folders: HashMap<i64, FolderCounts>,
}

#[derive(Default)]
struct FolderCounts {
    parent: Option<i64>,
    direct: i64,
    recursive: i64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowseStatus {
    pub revision: u64,
    pub counting: bool,
    pub file_count: Option<i64>,
    pub covered_by_watch: bool,
}

// The serial scan worker owns the inventory only until it completes, yields or fails.
pub(super) struct ScanActivity {
    activity: BrowseActivity,
    root_id: i64,
}

impl BrowseActivity {
    pub(crate) fn subscribe_thumbnail_ready(&self) -> broadcast::Receiver<i64> {
        self.thumbnail_ready
            .get_or_init(|| broadcast::channel(128).0)
            .subscribe()
    }

    pub(crate) fn thumbnail_published(&self, file_id: i64) {
        if let Some(sender) = self.thumbnail_ready.get() {
            let _ = sender.send(file_id);
        }
    }

    pub(super) fn begin(&self, root_id: i64, scope: i64, whole_root: bool) -> ScanActivity {
        let mut roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        let root = roots.entry(root_id).or_default();
        root.inventory = Some(Inventory {
            scope,
            whole_root,
            counting: true,
            invalidated: false,
            watched_paths: HashSet::new(),
            folders: HashMap::from([(scope, FolderCounts::default())]),
        });
        ScanActivity {
            activity: self.clone(),
            root_id,
        }
    }

    pub fn set_watching(&self, root_id: i64, enabled: bool) {
        let mut roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        let root = roots.entry(root_id).or_default();
        root.watch = enabled.then(WatchCoverage::default);
        if !enabled {
            if let Some(inventory) = &mut root.inventory {
                inventory.invalidated = true;
            }
        }
    }

    pub fn watch_gap(&self, root_id: i64) {
        let mut roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        let root = roots.entry(root_id).or_default();
        if let Some(watch) = &mut root.watch {
            *watch = WatchCoverage::default();
        }
        if let Some(inventory) = &mut root.inventory {
            inventory.invalidated = true;
        }
        root.revision += 1;
    }

    pub fn watch_changed(&self, root_id: i64, path: Option<&Path>) {
        let mut roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        let root = roots.entry(root_id).or_default();
        if let Some(inventory) = &mut root.inventory {
            inventory.invalidated = true;
            if !inventory.counting {
                if let Some(path) = path {
                    inventory.watched_paths.insert(path.to_owned());
                }
            }
        }
        root.revision += 1;
    }

    pub(super) fn take_watched_paths(&self, root_id: i64) -> HashSet<PathBuf> {
        let mut roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        roots
            .get_mut(&root_id)
            .and_then(|root| root.inventory.as_mut())
            .map(|inventory| std::mem::take(&mut inventory.watched_paths))
            .unwrap_or_default()
    }

    pub(super) fn batch_published(&self, root_id: i64) {
        self.roots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(root_id)
            .or_default()
            .revision += 1;
    }

    // Reuse a cached aggregate during a scan instead of reading it again after each batch.
    pub(crate) fn stats_revision(&self, root_id: Option<i64>) -> Option<u64> {
        let roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(id) = root_id {
            let Some(root) = roots.get(&id) else {
                return Some(0);
            };
            return root.inventory.is_none().then_some(root.revision);
        }
        roots.values().try_fold(0u64, |sum, root| {
            root.inventory
                .is_none()
                .then_some(sum.wrapping_add(root.revision))
        })
    }

    pub fn status(&self, root_id: i64, folder_id: Option<i64>, recursive: bool) -> BrowseStatus {
        let roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        let root = roots.get(&root_id);
        let inventory = root.and_then(|root| root.inventory.as_ref());
        let file_count = inventory.and_then(|inventory| {
            let id = folder_id.or_else(|| inventory.whole_root.then_some(inventory.scope))?;
            let counts = inventory.folders.get(&id)?;
            Some(if recursive || folder_id.is_none() {
                counts.recursive
            } else {
                counts.direct
            })
        });
        BrowseStatus {
            revision: root.map_or(0, |r| r.revision),
            counting: inventory
                .is_some_and(|i| i.counting && (i.whole_root || file_count.is_some())),
            file_count,
            covered_by_watch: root.and_then(|r| r.watch.as_ref()).is_some_and(|watch| {
                watch.whole_root || folder_id.is_some_and(|id| watch.scopes.contains(&id))
            }),
        }
    }
}

impl ScanActivity {
    pub fn count(&self, folder: i64, parent: Option<i64>, files: i64) {
        let mut roots = self
            .activity
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(inventory) = roots
            .get_mut(&self.root_id)
            .and_then(|r| r.inventory.as_mut())
        else {
            return;
        };
        let counts = inventory.folders.entry(folder).or_default();
        counts.parent = parent;
        counts.direct += files;
        counts.recursive += files;
        let mut ancestor = parent;
        while let Some(counts) = ancestor.and_then(|id| inventory.folders.get_mut(&id)) {
            counts.recursive += files;
            ancestor = counts.parent;
        }
    }

    pub fn invalidated(&self) -> bool {
        let roots = self
            .activity
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        roots
            .get(&self.root_id)
            .and_then(|r| r.inventory.as_ref())
            .is_none_or(|i| i.invalidated)
    }

    pub fn complete(&self) {
        let mut roots = self
            .activity
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(root) = roots.get_mut(&self.root_id) else {
            return;
        };
        if let (Some(watch), Some(inventory)) = (&mut root.watch, &root.inventory) {
            if inventory.invalidated {
                return;
            }
            if inventory.whole_root {
                watch.whole_root = true;
                watch.scopes.clear();
            } else if !watch.whole_root {
                watch.scopes.insert(inventory.scope);
            }
        }
    }

    pub fn finish_count(&self) {
        let mut roots = self
            .activity
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(inventory) = roots
            .get_mut(&self.root_id)
            .and_then(|r| r.inventory.as_mut())
        {
            inventory.counting = false;
        }
    }
}

impl Drop for ScanActivity {
    fn drop(&mut self) {
        let mut roots = self
            .activity
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(root) = roots.get_mut(&self.root_id) {
            root.inventory = None;
            root.revision += 1;
        }
    }
}
