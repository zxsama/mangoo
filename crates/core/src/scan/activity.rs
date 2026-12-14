use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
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
    ordered: Option<OrderedIndex>,
    folders: HashMap<i64, FolderCounts>,
}

struct OrderedIndex {
    // A zero slot is still a placeholder. Never expose an ID until its batch commits.
    ids: Vec<i64>,
    has_times: bool,
    directory_ids: Vec<i64>,
    selection: Option<Arc<FolderSelection>>,
    orders: Option<InventoryOrders>,
    requested: Option<WindowRequest>,
    last_window: Instant,
}

struct FolderSelection {
    folder: i64,
    recursive: bool,
    included: Vec<bool>,
}

impl FolderSelection {
    fn new(
        folder: i64,
        recursive: bool,
        directories: &[i64],
        folders: &HashMap<i64, FolderCounts>,
    ) -> Self {
        let included = directories
            .iter()
            .map(|&directory| {
                let mut current = Some(directory);
                while let Some(id) = current {
                    if id == folder {
                        return true;
                    }
                    if !recursive {
                        break;
                    }
                    current = folders.get(&id).and_then(|counts| counts.parent);
                }
                false
            })
            .collect();
        Self {
            folder,
            recursive,
            included,
        }
    }
}

struct WindowRequest {
    range: Range<usize>,
    by_time: bool,
    selection: Option<Arc<FolderSelection>>,
}

struct InventoryOrders {
    by_name: RankOrder,
    by_time: RankOrder,
    directories: Vec<u32>,
}

impl InventoryOrders {
    fn order(&self, by_time: bool) -> &RankOrder {
        if by_time {
            &self.by_time
        } else {
            &self.by_name
        }
    }

    fn includes(&self, request: &WindowRequest, rank: u32) -> bool {
        request
            .selection
            .as_ref()
            .is_none_or(|selection| selection.included[self.directories[rank as usize] as usize])
    }

    // Project the live order so a newly committed tie has the same position
    // in a folder as in the filtered catalog, even after a jump in another scope.
    fn window(&self, request: &WindowRequest) -> Vec<u32> {
        let order = self.order(request.by_time);
        if request.selection.is_none() {
            return order.ranks[request.range.clone()].to_vec();
        }
        order
            .ranks
            .iter()
            .copied()
            .filter(|&rank| self.includes(request, rank))
            .skip(request.range.start)
            .take(request.range.len())
            .collect()
    }

    fn missing(&self, request: &WindowRequest, ids: &[i64]) -> Vec<Range<usize>> {
        let order = self.order(request.by_time);
        let window = self.window(request);
        let Some(&first) = window.first() else {
            return Vec::new();
        };
        let slot = order.positions[first as usize] as usize;
        let start = order.starts[slot] as usize;
        let mut ranks: Vec<_> = order.ranks[start..slot]
            .iter()
            .copied()
            .filter(|&rank| self.includes(request, rank))
            .chain(window)
            .map(|rank| rank as usize)
            .filter(|&rank| ids[rank] == 0)
            .take(4096)
            .collect();
        ranks.sort_unstable();
        let mut spans: Vec<Range<usize>> = Vec::new();
        for rank in ranks {
            if let Some(last) = spans.last_mut().filter(|r| r.end == rank) {
                last.end += 1;
            } else {
                spans.push(rank..rank + 1);
            }
        }
        spans
    }
}

// The catalog breaks ties by file ID. Each committed rank takes the first
// free slot in its tie group, independently in the two sort orders.
struct RankOrder {
    ranks: Vec<u32>,
    positions: Vec<u32>,
    starts: Vec<u32>,
}

impl RankOrder {
    fn by_name(starts: Vec<u32>) -> Self {
        let ranks: Vec<_> = (0..starts.len() as u32).collect();
        Self {
            positions: ranks.clone(),
            ranks,
            starts,
        }
    }

    fn by_time(times: &[i64], ids: &[i64]) -> Self {
        let mut ranks: Vec<_> = (0..times.len() as u32).collect();
        ranks.sort_unstable_by_key(|&rank| {
            let id = ids[rank as usize];
            (times[rank as usize], id == 0, id, rank)
        });
        let mut starts = Vec::with_capacity(times.len());
        let mut positions = vec![0; times.len()];
        let mut first = 0;
        for (slot, &rank) in ranks.iter().enumerate() {
            if slot > 0 && times[rank as usize] != times[ranks[slot - 1] as usize] {
                first = slot as u32;
            }
            starts.push(first);
            positions[rank as usize] = slot as u32;
        }
        Self {
            ranks,
            positions,
            starts,
        }
    }

    fn publish(&mut self, rank: usize, ids: &[i64]) {
        let slot = self.positions[rank] as usize;
        let start = self.starts[slot] as usize;
        let next = start + self.ranks[start..slot].partition_point(|&i| ids[i as usize] != 0);
        let displaced = self.ranks[next] as usize;
        self.ranks.swap(slot, next);
        self.positions.swap(rank, displaced);
    }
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
    pub ordered_inventory: bool,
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
            ordered: None,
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

    pub(super) fn batch_published(&self, root_id: i64, positions: &[usize], ids: &[i64]) {
        let mut roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        let root = roots.entry(root_id).or_default();
        if let Some(inventory) = root.inventory.as_mut().filter(|i| !i.invalidated) {
            if let Some(index) = inventory.ordered.as_mut() {
                if positions.len() != ids.len() || positions.iter().any(|&p| p >= index.ids.len()) {
                    inventory.ordered = None;
                } else {
                    for (&position, &id) in positions.iter().zip(ids) {
                        if let Some(orders) = index.orders.as_mut() {
                            orders.by_name.publish(position, &index.ids);
                            orders.by_time.publish(position, &index.ids);
                        }
                        index.ids[position] = id;
                    }
                }
            }
        }
        root.revision += 1;
    }

    pub(crate) fn inventory_window(
        &self,
        root_id: i64,
        folder_id: Option<i64>,
        recursive: bool,
        offset: usize,
        limit: usize,
        sort: &str,
    ) -> Option<(usize, Vec<i64>)> {
        let mut roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        let inventory = roots.get_mut(&root_id)?.inventory.as_mut()?;
        if inventory.invalidated {
            return None;
        }
        let folder = folder_id.filter(|&id| id != inventory.scope || !recursive);
        let index = inventory.ordered.as_mut()?;
        let by_time = matches!(sort, "mtime_asc" | "mtime_desc");
        if (by_time || folder.is_some()) && !index.has_times {
            return None;
        }
        let descending = matches!(sort, "name_desc" | "mtime_desc");
        let total = if let Some(id) = folder {
            let counts = inventory.folders.get(&id)?;
            (if recursive {
                counts.recursive
            } else {
                counts.direct
            }) as usize
        } else {
            index.ids.len()
        };
        let start = offset.min(total);
        let end = start.saturating_add(limit).min(total);
        let range = if descending {
            total - end..total - start
        } else {
            start..end
        };
        if range.is_empty() {
            return Some((total, Vec::new()));
        }
        index.last_window = Instant::now();
        let selection = folder.map(|id| {
            if let Some(s) = &index.selection {
                if s.folder == id && s.recursive == recursive {
                    return Arc::clone(s);
                }
            }
            let s = Arc::new(FolderSelection::new(
                id,
                recursive,
                &index.directory_ids,
                &inventory.folders,
            ));
            index.selection = Some(Arc::clone(&s));
            s
        });
        let request = WindowRequest {
            range,
            by_time,
            selection,
        };
        let mut ranks = if let Some(orders) = &index.orders {
            orders.window(&request)
        } else if by_time || request.selection.is_some() {
            index.requested = Some(request);
            return Some((total, Vec::new()));
        } else {
            request.range.clone().map(|slot| slot as u32).collect()
        };
        if descending {
            ranks.reverse();
        }
        let ids: Vec<_> = ranks
            .into_iter()
            .map(|rank| index.ids[rank as usize])
            .take_while(|id| *id != 0)
            .collect();
        if ids.len() < request.range.len() {
            index.requested = Some(request);
        }
        Some((total, ids))
    }

    pub(crate) fn writing_large_inventory(&self) -> bool {
        let roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        roots.values().any(|root| {
            root.inventory.as_ref().is_some_and(|i| {
                !i.counting
                    && i.folders.get(&i.scope).is_some_and(|counts| {
                        counts.recursive >= super::inventory::MAX_STAGED_FILES as i64
                    })
            })
        })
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
            ordered_inventory: inventory.is_some_and(|i| {
                !i.invalidated
                    && i.ordered.as_ref().is_some_and(|index| index.has_times)
                    && file_count.is_some()
            }),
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

    pub fn window_is_idle(&self, now: Instant) -> bool {
        let roots = self
            .activity
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        roots
            .get(&self.root_id)
            .and_then(|root| root.inventory.as_ref())
            .filter(|inventory| !inventory.invalidated)
            .and_then(|inventory| inventory.ordered.as_ref())
            .is_some_and(|index| {
                index.requested.is_none()
                    && now.saturating_duration_since(index.last_window) >= Duration::from_secs(3)
            })
    }

    pub fn take_requested_window(
        &self,
        load_keys: impl FnOnce() -> rusqlite::Result<super::inventory::InventoryKeys>,
    ) -> rusqlite::Result<Vec<Range<usize>>> {
        let mut roots = self
            .activity
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(index) = roots
            .get_mut(&self.root_id)
            .and_then(|root| root.inventory.as_mut())
            .filter(|i| !i.invalidated)
            .and_then(|i| i.ordered.as_mut())
        else {
            return Ok(Vec::new());
        };
        let Some(request) = index.requested.take() else {
            return Ok(Vec::new());
        };
        if let Some(orders) = &index.orders {
            return Ok(orders.missing(&request, &index.ids));
        }
        if !request.by_time && request.selection.is_none() {
            return Ok(vec![request.range]);
        }
        // Only the serial scan worker publishes IDs. Release the UI lock for
        // the optional secondary sort and recheck watch invalidation afterwards.
        let directory_count = index.directory_ids.len();
        let ids = index.ids.clone();
        drop(roots);
        let keys = load_keys()?;
        if keys.times.len() != ids.len()
            || keys.name_starts.len() != ids.len()
            || keys.directories.len() != ids.len()
            || keys
                .directories
                .iter()
                .any(|&d| d as usize >= directory_count)
        {
            return Err(rusqlite::Error::InvalidQuery);
        }
        let orders = InventoryOrders {
            by_name: RankOrder::by_name(keys.name_starts),
            by_time: RankOrder::by_time(&keys.times, &ids),
            directories: keys.directories,
        };
        let mut roots = self
            .activity
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(index) = roots
            .get_mut(&self.root_id)
            .and_then(|root| root.inventory.as_mut())
            .filter(|i| !i.invalidated)
            .and_then(|i| i.ordered.as_mut())
        else {
            return Ok(Vec::new());
        };
        let request = index.requested.take().unwrap_or(request);
        let ranges = orders.missing(&request, &ids);
        index.orders = Some(orders);
        Ok(ranges)
    }

    pub fn finish_count(
        &self,
        ordered_files: Option<usize>,
        has_times: bool,
        directories: impl IntoIterator<Item = i64>,
    ) {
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
            if inventory.whole_root && !inventory.invalidated {
                // At most 16 MiB for IDs and 56 MiB for optional sort and directory ranks.
                inventory.ordered =
                    ordered_files
                        .filter(|&n| n <= 2_097_152)
                        .map(|n| OrderedIndex {
                            ids: vec![0; n],
                            has_times,
                            directory_ids: directories.into_iter().collect(),
                            selection: None,
                            orders: None,
                            requested: None,
                            last_window: Instant::now(),
                        });
            }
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
