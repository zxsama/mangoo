use super::{visit_directory, Database, DirectoryEntry};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};
use std::sync::{Arc, Mutex};

const NETWORK_READERS: usize = 12;
const CHUNK_SIZE: usize = 64;
type Chunk = Vec<(PathBuf, DirectoryEntry)>;
type Reply = SyncSender<anyhow::Result<Chunk>>;

// Keep enumeration off the writer. Each reader can get at most two chunks ahead,
// and the scanner consumes directories in the same order as a serial BFS.
#[derive(Default)]
pub(super) struct DirectoryReader {
    jobs: Option<Sender<(PathBuf, Reply)>>,
    stopped: Arc<AtomicBool>,
    pending: VecDeque<Receiver<anyhow::Result<Chunk>>>,
    workers: Vec<std::thread::JoinHandle<()>>,
}

impl DirectoryReader {
    pub fn new(database: &Database, root: &Path, network: bool) -> anyhow::Result<Self> {
        let mut reader = Self::default();
        if !network {
            return Ok(reader);
        }
        let (tx, rx) = mpsc::channel::<(PathBuf, Reply)>();
        reader.jobs = Some(tx);
        let rx = Arc::new(Mutex::new(rx));
        for _ in 0..NETWORK_READERS {
            let rx = rx.clone();
            let stopped = reader.stopped.clone();
            let root = root.to_owned();
            let policy = database.scan_storage_policy();
            let worker = std::thread::Builder::new()
                .name("directory-reader".into())
                .spawn(move || loop {
                    let job = rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
                    let Ok((dir, reply)) = job else { break };
                    if stopped.load(Ordering::Relaxed) {
                        break;
                    }
                    let result = read_chunks(&root, &dir, &policy, &reply, &stopped);
                    let _ = reply.send(result.map(|_| Vec::new()));
                })?;
            reader.workers.push(worker);
        }
        Ok(reader)
    }

    pub fn prefetch<'a>(
        &mut self,
        directories: impl Iterator<Item = &'a PathBuf>,
    ) -> anyhow::Result<()> {
        let Some(worker) = &self.jobs else {
            return Ok(());
        };
        // Let short directories run ahead of a slow sibling without changing ordering.
        for path in directories
            .take(4 * NETWORK_READERS)
            .skip(self.pending.len())
        {
            let (tx, rx) = mpsc::sync_channel(2);
            worker
                .send((path.clone(), tx))
                .map_err(|_| anyhow::anyhow!("directory reader stopped"))?;
            self.pending.push_back(rx);
        }
        Ok(())
    }

    pub fn discard_next(&mut self) {
        let _ = self.pending.pop_front();
    }

    pub fn visit(
        &mut self,
        root: &Path,
        dir: &Path,
        mut accept: impl FnMut(&Path, DirectoryEntry) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        let Some(response) = self.pending.pop_front() else {
            crate::sync::file_policy::require_no_links(root, dir)?;
            return visit_directory(dir, false, accept);
        };
        loop {
            let entries = response.recv()??;
            if entries.is_empty() {
                return Ok(());
            }
            for (path, entry) in entries {
                accept(&path, entry)?;
            }
        }
    }
}

impl Drop for DirectoryReader {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Relaxed);
        self.pending.clear();
        self.jobs.take();
        for worker in self.workers.drain(..) {
            let _ = worker.join();
        }
    }
}

fn read_chunks(
    _root: &Path,
    dir: &Path,
    policy: &crate::sync::file_policy::StoragePathPolicy,
    reply: &Reply,
    stopped: &AtomicBool,
) -> anyhow::Result<()> {
    if policy.matches_known_storage_path(dir) {
        return Ok(());
    }
    let mut entries = Vec::with_capacity(CHUNK_SIZE);
    let mut marked_storage_directory = false;
    visit_directory(dir, true, |path, kind| {
        anyhow::ensure!(!stopped.load(Ordering::Relaxed), "scan stopped");
        if marked_storage_directory {
            return Ok(());
        }
        if matches!(kind, DirectoryEntry::File(_))
            && path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    name.eq_ignore_ascii_case(crate::library_path::MARKER_FILE_NAME)
                })
            && policy.is_marked_storage_directory(dir)?
        {
            marked_storage_directory = true;
            entries.clear();
            return Ok(());
        }
        if matches!(kind, DirectoryEntry::Folder(_, _)) && policy.matches_known_storage_path(path) {
            return Ok(());
        }
        entries.push((path.to_owned(), kind));
        if entries.len() == CHUNK_SIZE {
            let chunk = std::mem::replace(&mut entries, Vec::with_capacity(CHUNK_SIZE));
            reply
                .send(Ok(chunk))
                .map_err(|_| anyhow::anyhow!("scan stopped"))?;
        }
        Ok(())
    })?;
    if !marked_storage_directory && !entries.is_empty() {
        reply
            .send(Ok(entries))
            .map_err(|_| anyhow::anyhow!("scan stopped"))?;
    }
    Ok(())
}
