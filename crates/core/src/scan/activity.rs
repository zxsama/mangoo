use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

const SEARCH_PREFILTER_CACHE_CAPACITY: usize = 32;
const SEARCH_COUNT_CACHE_CAPACITY: usize = 128;
const EXCLUDED_FOLDER_IDS_CACHE_CAPACITY: usize = 32;
const RECURSIVE_COVER_CACHE_CAPACITY: usize = 2048;
const MEDIA_OFFSET_ANCHOR_SCOPES_CAPACITY: usize = 16;

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub(crate) struct SubtreeFolderTotals {
    pub media_count: i64,
    pub file_count: i64,
    pub image_count: i64,
    pub video_count: i64,
    pub total_size_bytes: i64,
    pub recursive_subfolder_count: i64,
    pub direct_subfolder_count: i64,
}

enum SubtreeFolderTotalsStorage {
    Dense {
        base_id: i64,
        entries: Vec<SubtreeFolderTotals>,
        present: Vec<bool>,
    },
    Sparse {
        entries: HashMap<i64, SubtreeFolderTotals>,
    },
}

pub(crate) struct SubtreeFolderTotalsMap {
    inner: SubtreeFolderTotalsStorage,
    root_totals: SubtreeFolderTotals,
}

impl SubtreeFolderTotalsMap {
    pub(crate) fn get(&self, folder_id: i64) -> Option<SubtreeFolderTotals> {
        match &self.inner {
            SubtreeFolderTotalsStorage::Dense {
                base_id,
                entries,
                present,
            } => {
                let offset = folder_id.checked_sub(*base_id)?;
                let idx = usize::try_from(offset).ok()?;
                if present.get(idx).copied().unwrap_or(false) {
                    entries.get(idx).copied()
                } else {
                    None
                }
            }
            SubtreeFolderTotalsStorage::Sparse { entries } => entries.get(&folder_id).copied(),
        }
    }

    pub(crate) fn root_totals(&self) -> SubtreeFolderTotals {
        self.root_totals
    }

    #[cfg(test)]
    pub(crate) fn is_dense(&self) -> bool {
        matches!(self.inner, SubtreeFolderTotalsStorage::Dense { .. })
    }
}

enum SubtreeBuilderInner {
    Dense {
        base_id: i64,
        present: Vec<bool>,
        parent_slot: Vec<u32>,
        in_degree: Vec<u32>,
        entries: Vec<SubtreeFolderTotals>,
    },
    Sparse {
        ids: Vec<i64>,
        index_by_id: HashMap<i64, usize>,
        parent_slot: Vec<u32>,
        in_degree: Vec<u32>,
        entries: Vec<SubtreeFolderTotals>,
    },
}

pub(crate) struct SubtreeFolderTotalsBuilder {
    inner: SubtreeBuilderInner,
}

impl SubtreeFolderTotalsBuilder {
    pub(crate) fn new(edges: &[(i64, Option<i64>)]) -> Self {
        if edges.is_empty() {
            return Self {
                inner: SubtreeBuilderInner::Dense {
                    base_id: 0,
                    present: Vec::new(),
                    parent_slot: Vec::new(),
                    in_degree: Vec::new(),
                    entries: Vec::new(),
                },
            };
        }

        let mut min_id = i64::MAX;
        let mut max_id = i64::MIN;
        for &(id, _) in edges {
            if id < min_id {
                min_id = id;
            }
            if id > max_id {
                max_id = id;
            }
        }

        let max_dense_span = edges.len().saturating_mul(4).max(4_096);
        let dense_span = max_id
            .checked_sub(min_id)
            .and_then(|d| usize::try_from(d).ok())
            .and_then(|d| d.checked_add(1))
            .filter(|&span| span <= max_dense_span && span < (u32::MAX as usize));

        if let Some(span) = dense_span {
            let mut present = vec![false; span];
            let mut parent_slot = vec![u32::MAX; span];
            let mut in_degree = vec![0u32; span];
            let entries = vec![SubtreeFolderTotals::default(); span];

            for &(id, parent_id) in edges {
                let slot = (id - min_id) as usize;
                present[slot] = true;
                if let Some(pid) = parent_id {
                    if pid != id && pid >= min_id && pid <= max_id {
                        parent_slot[slot] = (pid - min_id) as u32;
                    }
                }
            }
            for slot in 0..span {
                if !present[slot] {
                    continue;
                }
                let p = parent_slot[slot];
                if p != u32::MAX {
                    if present[p as usize] {
                        in_degree[p as usize] += 1;
                    } else {
                        parent_slot[slot] = u32::MAX;
                    }
                }
            }
            Self {
                inner: SubtreeBuilderInner::Dense {
                    base_id: min_id,
                    present,
                    parent_slot,
                    in_degree,
                    entries,
                },
            }
        } else {
            let mut ids = Vec::with_capacity(edges.len());
            let mut index_by_id = HashMap::with_capacity(edges.len());
            for &(id, _) in edges {
                if !index_by_id.contains_key(&id) {
                    let idx = ids.len();
                    index_by_id.insert(id, idx);
                    ids.push(id);
                }
            }
            let n = ids.len();
            let mut parent_slot = vec![u32::MAX; n];
            let mut in_degree = vec![0u32; n];
            let entries = vec![SubtreeFolderTotals::default(); n];
            for &(id, parent_id) in edges {
                if let (Some(&slot), Some(pid)) = (index_by_id.get(&id), parent_id) {
                    if pid != id {
                        if let Some(&p_slot) = index_by_id.get(&pid) {
                            if parent_slot[slot] == u32::MAX {
                                parent_slot[slot] = p_slot as u32;
                                in_degree[p_slot] += 1;
                            }
                        }
                    }
                }
            }
            Self {
                inner: SubtreeBuilderInner::Sparse {
                    ids,
                    index_by_id,
                    parent_slot,
                    in_degree,
                    entries,
                },
            }
        }
    }

    pub(crate) fn add_direct_counts(
        &mut self,
        folder_id: i64,
        media: i64,
        files: i64,
        size_bytes: i64,
        images: i64,
        videos: i64,
    ) {
        let entry = match &mut self.inner {
            SubtreeBuilderInner::Dense {
                base_id,
                present,
                entries,
                ..
            } => {
                let Some(offset) = folder_id.checked_sub(*base_id) else {
                    return;
                };
                let Ok(slot) = usize::try_from(offset) else {
                    return;
                };
                if !present.get(slot).copied().unwrap_or(false) {
                    return;
                }
                &mut entries[slot]
            }
            SubtreeBuilderInner::Sparse {
                index_by_id,
                entries,
                ..
            } => {
                let Some(&slot) = index_by_id.get(&folder_id) else {
                    return;
                };
                &mut entries[slot]
            }
        };
        entry.media_count += media;
        entry.file_count += files;
        entry.image_count += images;
        entry.video_count += videos;
        entry.total_size_bytes += size_bytes;
    }

    pub(crate) fn finish(self) -> SubtreeFolderTotalsMap {
        fn propagate_bottom_up(
            present: Option<&[bool]>,
            parent_slot: &[u32],
            in_degree: &mut [u32],
            entries: &mut [SubtreeFolderTotals],
        ) -> SubtreeFolderTotals {
            let n = entries.len();
            let mut stack: Vec<usize> = Vec::with_capacity(n / 2 + 1);
            for slot in 0..n {
                if present.is_none_or(|mask| mask[slot]) && in_degree[slot] == 0 {
                    stack.push(slot);
                }
            }
            while let Some(u) = stack.pop() {
                let p = parent_slot[u];
                if p != u32::MAX {
                    let child = entries[u];
                    let p_idx = p as usize;
                    let parent = &mut entries[p_idx];
                    parent.media_count += child.media_count;
                    parent.file_count += child.file_count;
                    parent.image_count += child.image_count;
                    parent.video_count += child.video_count;
                    parent.total_size_bytes += child.total_size_bytes;
                    parent.direct_subfolder_count += 1;
                    parent.recursive_subfolder_count += child.recursive_subfolder_count + 1;
                    in_degree[p_idx] -= 1;
                    if in_degree[p_idx] == 0 {
                        stack.push(p_idx);
                    }
                }
            }
            let mut root_totals = SubtreeFolderTotals::default();
            for (slot, entry) in entries.iter().enumerate() {
                if present.is_none_or(|mask| mask[slot]) {
                    root_totals.media_count = root_totals.media_count.max(entry.media_count);
                    root_totals.file_count = root_totals.file_count.max(entry.file_count);
                    root_totals.image_count = root_totals.image_count.max(entry.image_count);
                    root_totals.video_count = root_totals.video_count.max(entry.video_count);
                    root_totals.total_size_bytes =
                        root_totals.total_size_bytes.max(entry.total_size_bytes);
                    root_totals.recursive_subfolder_count = root_totals
                        .recursive_subfolder_count
                        .max(entry.recursive_subfolder_count);
                    root_totals.direct_subfolder_count = root_totals
                        .direct_subfolder_count
                        .max(entry.direct_subfolder_count);
                }
            }
            root_totals
        }

        match self.inner {
            SubtreeBuilderInner::Dense {
                base_id,
                present,
                parent_slot,
                mut in_degree,
                mut entries,
            } => {
                let root_totals =
                    propagate_bottom_up(Some(&present), &parent_slot, &mut in_degree, &mut entries);
                SubtreeFolderTotalsMap {
                    inner: SubtreeFolderTotalsStorage::Dense {
                        base_id,
                        entries,
                        present,
                    },
                    root_totals,
                }
            }
            SubtreeBuilderInner::Sparse {
                ids,
                parent_slot,
                mut in_degree,
                mut entries,
                ..
            } => {
                let root_totals =
                    propagate_bottom_up(None, &parent_slot, &mut in_degree, &mut entries);
                let map = ids.into_iter().zip(entries).collect();
                SubtreeFolderTotalsMap {
                    inner: SubtreeFolderTotalsStorage::Sparse { entries: map },
                    root_totals,
                }
            }
        }
    }
}

pub(crate) type SearchPrefilterKey = (Option<i64>, Option<i64>, Vec<String>);

#[derive(Default)]
struct CachedSearchPrefilters {
    generation: u64,
    entries: VecDeque<(SearchPrefilterKey, Option<Arc<Vec<i64>>>)>,
}

pub(crate) type SearchCountKey = (Option<i64>, Option<i64>, bool, String);

#[derive(Default)]
struct CachedSearchCounts {
    generation: u64,
    entries: VecDeque<(SearchCountKey, i64)>,
}

pub(crate) type ExcludedFolderIdsKey = (Option<i64>, Vec<String>);

#[derive(Default)]
struct CachedExcludedFolderIds {
    generation: u64,
    entries: VecDeque<(ExcludedFolderIdsKey, Arc<Vec<i64>>)>,
}

type RecursiveCoverKey = (i64, i64, u8, i64);

#[derive(Default)]
struct CachedRecursiveCovers {
    generation: u64,
    entries: HashMap<RecursiveCoverKey, (Vec<i64>, bool)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum MediaOffsetAnchorValue {
    Text(String),
    Integer(i64),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct MediaOffsetAnchor {
    pub key: MediaOffsetAnchorValue,
    pub id: i64,
}

// (root_id, direct_folder_id, sort_bucket, kind_bucket)
// Stored in ascending (key ASC, id ASC) coordinates so both ASC and DESC pages share anchors.
pub(crate) type MediaOffsetAnchorKey = (Option<i64>, Option<i64>, u8, u8);

#[derive(Default)]
struct CachedMediaOffsetAnchors {
    generation: u64,
    entries: VecDeque<(MediaOffsetAnchorKey, BTreeMap<i64, MediaOffsetAnchor>)>,
}

#[derive(Clone, Default)]
pub(crate) struct BrowseActivity {
    roots: Arc<Mutex<HashMap<i64, RootActivity>>>,
    thumbnail_ready: Arc<OnceLock<broadcast::Sender<i64>>>,
    exclusions_generation: Arc<AtomicU64>,
    thumbnail_stats_generation: Arc<AtomicU64>,
    last_thumbnail_stats_bump_ms: Arc<AtomicI64>,
    subtree_counts_generation: Arc<AtomicU64>,
    subtree_counts_cache: Arc<Mutex<HashMap<i64, CachedRootSubtreeCounts>>>,
    subtree_counts_build_lock: Arc<Mutex<()>>,
    files_order_generation: Arc<AtomicU64>,
    search_prefilter_cache: Arc<Mutex<CachedSearchPrefilters>>,
    search_count_cache: Arc<Mutex<CachedSearchCounts>>,
    excluded_folder_ids_cache: Arc<Mutex<CachedExcludedFolderIds>>,
    recursive_cover_cache: Arc<Mutex<CachedRecursiveCovers>>,
    media_offset_anchors_cache: Arc<Mutex<CachedMediaOffsetAnchors>>,
}

struct CachedRootSubtreeCounts {
    generation: u64,
    totals: Arc<SubtreeFolderTotalsMap>,
}

#[derive(Default)]
struct RootActivity {
    revision: u64,
    inventory: Option<Inventory>,
    watch: Option<WatchCoverage>,
    focused_folder: Option<i64>,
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
        self.bump_thumbnail_stats_throttled();
        if let Some(sender) = self.thumbnail_ready.get() {
            let _ = sender.send(file_id);
        }
    }

    pub(crate) fn bump_thumbnail_stats_immediate(&self) {
        let now_ms = crate::db::unix_timestamp_millis();
        self.last_thumbnail_stats_bump_ms
            .store(now_ms, Ordering::Release);
        self.thumbnail_stats_generation
            .fetch_add(1, Ordering::AcqRel);
    }

    pub(crate) fn bump_thumbnail_stats_throttled(&self) {
        const THROTTLE_MS: i64 = 2_000;
        let now_ms = crate::db::unix_timestamp_millis();
        let last_ms = self.last_thumbnail_stats_bump_ms.load(Ordering::Acquire);
        if now_ms.saturating_sub(last_ms) < THROTTLE_MS {
            return;
        }
        if self
            .last_thumbnail_stats_bump_ms
            .compare_exchange(last_ms, now_ms, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            self.thumbnail_stats_generation
                .fetch_add(1, Ordering::AcqRel);
        }
    }

    pub(crate) fn bump_exclusions(&self) {
        self.exclusions_generation.fetch_add(1, Ordering::AcqRel);
    }

    pub(crate) fn exclusions_generation(&self) -> u64 {
        self.exclusions_generation.load(Ordering::Acquire)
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

    pub(super) fn folders_published(&self, root_id: i64) {
        let mut roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        let root = roots.entry(root_id).or_default();
        root.revision += 1;
    }

    pub(crate) fn merge_folder_file_counts(&self, folders: &mut [crate::db::FolderRecord]) {
        if folders.is_empty() {
            return;
        }
        let roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        for folder in folders {
            if let Some(counts) = roots
                .get(&folder.root_id)
                .and_then(|root| root.inventory.as_ref())
                .and_then(|inventory| inventory.folders.get(&folder.id))
            {
                folder.file_count = folder.file_count.max(counts.recursive);
            }
        }
    }

    pub(crate) fn focus_folder(&self, root_id: i64, folder_id: i64) {
        let mut roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(root) = roots.get_mut(&root_id) {
            if root.inventory.as_ref().is_some_and(|i| i.counting) {
                root.focused_folder = Some(folder_id);
            }
        }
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
                (!i.counting
                    && i.folders.get(&i.scope).is_some_and(|counts| {
                        counts.recursive >= super::inventory::MAX_STAGED_FILES as i64
                    }))
                    || (i.whole_root && i.counting && i.folders.len() >= 256)
            })
        })
    }

    // Reuse a cached aggregate during a scan instead of reading it again after each batch.
    pub(crate) fn stats_revision(&self, root_id: Option<i64>) -> Option<u64> {
        let thumb_gen = self
            .thumbnail_stats_generation
            .load(Ordering::Acquire)
            .rotate_left(17);
        let roots = self.roots.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(id) = root_id {
            let Some(root) = roots.get(&id) else {
                return Some(thumb_gen);
            };
            return root
                .inventory
                .is_none()
                .then_some(root.revision.wrapping_add(thumb_gen));
        }
        roots
            .values()
            .try_fold(0u64, |sum, root| {
                root.inventory
                    .is_none()
                    .then_some(sum.wrapping_add(root.revision))
            })
            .map(|sum| sum.wrapping_add(thumb_gen))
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
    pub fn take_focused_folder(&self) -> Option<i64> {
        let mut roots = self
            .activity
            .roots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        roots
            .get_mut(&self.root_id)
            .and_then(|root| root.focused_folder.take())
    }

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
                watch.scopes.extend(inventory.folders.keys().copied());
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
            root.focused_folder = None;
            root.revision += 1;
        }
    }
}

impl BrowseActivity {
    pub(crate) fn bump_subtree_cache_generation(&self) {
        self.subtree_counts_generation
            .fetch_add(1, Ordering::AcqRel);
    }

    pub(crate) fn subtree_counts_generation(&self) -> u64 {
        self.subtree_counts_generation.load(Ordering::Acquire)
    }

    pub(crate) fn cached_root_subtree_counts(
        &self,
        root_id: i64,
        generation: u64,
    ) -> Option<Arc<SubtreeFolderTotalsMap>> {
        let cache = self
            .subtree_counts_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache
            .get(&root_id)
            .filter(|entry| entry.generation == generation)
            .map(|entry| Arc::clone(&entry.totals))
    }

    pub(crate) fn subtree_counts_build_guard(&self) -> std::sync::MutexGuard<'_, ()> {
        self.subtree_counts_build_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn store_root_subtree_counts(
        &self,
        root_id: i64,
        generation: u64,
        totals: Arc<SubtreeFolderTotalsMap>,
    ) {
        let mut cache = self
            .subtree_counts_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if self.subtree_counts_generation.load(Ordering::Acquire) == generation {
            cache.insert(root_id, CachedRootSubtreeCounts { generation, totals });
        }
    }

    pub(crate) fn bump_files_order_generation(&self) {
        self.files_order_generation.fetch_add(1, Ordering::AcqRel);
    }

    pub(crate) fn files_order_generation(&self) -> u64 {
        self.files_order_generation.load(Ordering::Acquire)
    }

    pub(crate) fn cached_search_prefilter(
        &self,
        generation: u64,
        key: &SearchPrefilterKey,
    ) -> Option<Option<Arc<Vec<i64>>>> {
        let mut cache = self
            .search_prefilter_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.generation != generation {
            cache.generation = generation;
            cache.entries.clear();
            return None;
        }
        let pos = cache.entries.iter().position(|(k, _)| k == key)?;
        let entry = cache.entries.remove(pos)?;
        let value = entry.1.as_ref().map(Arc::clone);
        cache.entries.push_back(entry);
        Some(value)
    }

    pub(crate) fn store_search_prefilter(
        &self,
        generation: u64,
        key: SearchPrefilterKey,
        value: Option<Arc<Vec<i64>>>,
    ) {
        if self.files_order_generation.load(Ordering::Acquire) != generation {
            return;
        }
        let mut cache = self
            .search_prefilter_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.generation != generation {
            cache.generation = generation;
            cache.entries.clear();
        }
        if let Some(pos) = cache.entries.iter().position(|(k, _)| k == &key) {
            cache.entries.remove(pos);
        }
        while cache.entries.len() >= SEARCH_PREFILTER_CACHE_CAPACITY {
            cache.entries.pop_front();
        }
        cache.entries.push_back((key, value));
    }

    pub(crate) fn cached_search_count(&self, generation: u64, key: &SearchCountKey) -> Option<i64> {
        let mut cache = self
            .search_count_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.generation != generation {
            cache.generation = generation;
            cache.entries.clear();
            return None;
        }
        let pos = cache.entries.iter().position(|(k, _)| k == key)?;
        let entry = cache.entries.remove(pos)?;
        let value = entry.1;
        cache.entries.push_back(entry);
        Some(value)
    }

    pub(crate) fn store_search_count(&self, generation: u64, key: SearchCountKey, count: i64) {
        if self.files_order_generation.load(Ordering::Acquire) != generation {
            return;
        }
        let mut cache = self
            .search_count_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.generation != generation {
            cache.generation = generation;
            cache.entries.clear();
        }
        if let Some(pos) = cache.entries.iter().position(|(k, _)| k == &key) {
            cache.entries.remove(pos);
        }
        while cache.entries.len() >= SEARCH_COUNT_CACHE_CAPACITY {
            cache.entries.pop_front();
        }
        cache.entries.push_back((key, count));
    }

    pub(crate) fn cached_excluded_folder_ids(
        &self,
        generation: u64,
        key: &ExcludedFolderIdsKey,
    ) -> Option<Arc<Vec<i64>>> {
        let mut cache = self
            .excluded_folder_ids_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.generation != generation {
            cache.generation = generation;
            cache.entries.clear();
            return None;
        }
        let pos = cache.entries.iter().position(|(k, _)| k == key)?;
        let entry = cache.entries.remove(pos)?;
        let value = Arc::clone(&entry.1);
        cache.entries.push_back(entry);
        Some(value)
    }

    pub(crate) fn store_excluded_folder_ids(
        &self,
        generation: u64,
        key: ExcludedFolderIdsKey,
        value: Arc<Vec<i64>>,
    ) {
        if self.files_order_generation.load(Ordering::Acquire) != generation {
            return;
        }
        let mut cache = self
            .excluded_folder_ids_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.generation != generation {
            cache.generation = generation;
            cache.entries.clear();
        }
        if let Some(pos) = cache.entries.iter().position(|(k, _)| k == &key) {
            cache.entries.remove(pos);
        }
        while cache.entries.len() >= EXCLUDED_FOLDER_IDS_CACHE_CAPACITY {
            cache.entries.pop_front();
        }
        cache.entries.push_back((key, value));
    }

    pub(crate) fn cached_recursive_cover(
        &self,
        generation: u64,
        root_id: i64,
        folder_id: i64,
        kind_bucket: u8,
        limit: i64,
    ) -> Option<(Vec<i64>, bool)> {
        let mut cache = self
            .recursive_cover_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.generation != generation {
            cache.generation = generation;
            cache.entries.clear();
            return None;
        }
        cache
            .entries
            .get(&(root_id, folder_id, kind_bucket, limit))
            .cloned()
    }

    pub(crate) fn store_recursive_cover(
        &self,
        generation: u64,
        root_id: i64,
        folder_id: i64,
        kind_bucket: u8,
        limit: i64,
        file_ids: Vec<i64>,
        has_more: bool,
    ) {
        if self.files_order_generation.load(Ordering::Acquire) != generation {
            return;
        }
        let mut cache = self
            .recursive_cover_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.generation != generation {
            cache.generation = generation;
            cache.entries.clear();
        }
        let key = (root_id, folder_id, kind_bucket, limit);
        if cache.entries.len() >= RECURSIVE_COVER_CACHE_CAPACITY
            && !cache.entries.contains_key(&key)
        {
            cache.entries.clear();
        }
        cache.entries.insert(key, (file_ids, has_more));
    }

    pub(crate) fn nearest_media_offset_anchors(
        &self,
        generation: u64,
        scope: &MediaOffsetAnchorKey,
        asc_start: i64,
        asc_end: i64,
    ) -> (
        Option<(i64, MediaOffsetAnchor)>,
        Option<(i64, MediaOffsetAnchor)>,
    ) {
        let mut cache = self
            .media_offset_anchors_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.generation != generation {
            cache.generation = generation;
            cache.entries.clear();
            return (None, None);
        }
        let Some(pos) = cache.entries.iter().position(|(k, _)| k == scope) else {
            return (None, None);
        };
        let entry = cache.entries.remove(pos).unwrap();
        let lower = entry
            .1
            .range(..=asc_start)
            .next_back()
            .map(|(&offset, anchor)| (offset, anchor.clone()));
        let upper = entry
            .1
            .range(asc_end..)
            .next()
            .map(|(&offset, anchor)| (offset, anchor.clone()));
        cache.entries.push_back(entry);
        (lower, upper)
    }

    pub(crate) fn store_media_offset_anchors(
        &self,
        generation: u64,
        scope: MediaOffsetAnchorKey,
        anchors: Vec<(i64, MediaOffsetAnchor)>,
    ) {
        if anchors.is_empty() || self.files_order_generation.load(Ordering::Acquire) != generation {
            return;
        }
        let mut cache = self
            .media_offset_anchors_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.generation != generation {
            cache.generation = generation;
            cache.entries.clear();
        }
        let mut map = if let Some(pos) = cache.entries.iter().position(|(k, _)| k == &scope) {
            cache.entries.remove(pos).unwrap().1
        } else {
            while cache.entries.len() >= MEDIA_OFFSET_ANCHOR_SCOPES_CAPACITY {
                cache.entries.pop_front();
            }
            BTreeMap::new()
        };
        for (offset, anchor) in anchors {
            map.insert(offset, anchor);
        }
        cache.entries.push_back((scope, map));
    }
}
