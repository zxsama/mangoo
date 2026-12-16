use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use anyhow::{ensure, Result};
use mangoo_provider_wire::hex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const MAGIC: &[u8; 8] = b"MGOSYN01";
const HEADER: u64 = 8 + 2 + 8 + 32;
pub const MAX_OBJECT: u64 = 64 * 1024 * 1024;
const MAX_UPLOADS: usize = 4;

#[derive(Debug)]
pub struct Metadata {
    pub key: String,
    pub size: u64,
    pub hash: [u8; 32],
}

pub fn namespace(value: &str) -> Result<&str> {
    let uuid = Uuid::parse_str(value)?;
    ensure!(
        !uuid.is_nil() && uuid.to_string() == value,
        "invalid library identity"
    );
    Ok(value)
}

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    metadata.file_type().is_symlink()
}

pub fn check_directory(path: &Path) -> Result<()> {
    let stat = fs::symlink_metadata(path)?;
    ensure!(stat.is_dir() && !is_link(&stat), "invalid sync directory");
    Ok(())
}

fn create_directory(path: &Path) -> Result<()> {
    match fs::create_dir(path) {
        Err(error) if error.kind() != io::ErrorKind::AlreadyExists => return Err(error.into()),
        _ => check_directory(path),
    }
}

fn open_file(path: &Path, append: bool) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).append(append);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    let file = options.open(path)?;
    let stat = file.metadata()?;
    ensure!(stat.is_file() && !is_link(&stat), "invalid sync object");
    Ok(file)
}

pub fn class(key: &str) -> &'static str {
    if key == "library-descriptor"
        || key
            .strip_prefix("descriptors/")
            .and_then(|value| value.strip_suffix(".json"))
            .is_some_and(|hash| {
                hash.len() == 64
                    && hash
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
    {
        "catalog"
    } else if key.starts_with("content/") {
        "content"
    } else {
        "changes"
    }
}

pub fn file_name(key: &str) -> String {
    format!("{}.mgo", hex(&Sha256::digest(key.as_bytes())))
}

fn validate_key(key: &str) -> Result<()> {
    ensure!(
        !key.is_empty()
            && key.len() <= 1024
            && !key.contains('\\')
            && !key.chars().any(char::is_control)
            && key.split('/').all(|s| !matches!(s, "" | "." | "..")),
        "invalid object key"
    );
    Ok(())
}

impl Metadata {
    pub fn new(key: &str, size: u64, hash: [u8; 32]) -> Result<Self> {
        validate_key(key)?;
        ensure!(size <= MAX_OBJECT, "object too large");
        Ok(Self {
            key: key.to_owned(),
            size,
            hash,
        })
    }

    pub fn json(&self) -> Value {
        let digest = hex(&self.hash);
        json!({"key": self.key, "size":self.size, "sha256":digest,"etag":digest})
    }

    fn offset(&self) -> u64 {
        HEADER + self.key.len() as u64
    }

    fn write(&self, file: &mut File) -> Result<()> {
        file.write_all(MAGIC)?;
        file.write_all(&(self.key.len() as u16).to_le_bytes())?;
        file.write_all(&self.size.to_le_bytes())?;
        file.write_all(&self.hash)?;
        file.write_all(self.key.as_bytes())?;
        Ok(())
    }

    fn read(file: &mut File, partial: bool) -> Result<Self> {
        let mut header = [0u8; HEADER as usize];
        file.read_exact(&mut header)?;
        ensure!(&header[..8] == MAGIC, "unknown sync format");
        let length = u16::from_le_bytes(header[8..10].try_into()?) as usize;
        ensure!((1..=1024).contains(&length), "invalid key length");
        let size = u64::from_le_bytes(header[10..18].try_into()?);
        let mut key = vec![0; length];
        file.read_exact(&mut key)?;
        let meta = Self::new(std::str::from_utf8(&key)?, size, header[18..].try_into()?)?;
        let bytes = file.metadata()?.len();
        ensure!(
            bytes == meta.offset() + size || (partial && bytes < meta.offset() + size),
            "truncated object"
        );
        Ok(meta)
    }
}

pub fn inspect(path: &Path) -> Result<Metadata> {
    Metadata::read(&mut open_file(path, false)?, false)
}

pub struct Store {
    pub root: PathBuf,
    pub state: PathBuf,
}

impl Store {
    pub fn open(folder: &Path, state: &Path) -> Result<Self> {
        ensure!(
            folder.is_absolute() && state.is_absolute(),
            "expected absolute directories"
        );
        check_directory(folder)?;
        let folder = folder.canonicalize()?;
        fs::create_dir_all(state)?;
        let state = state.canonicalize()?;
        ensure!(
            !state.starts_with(&folder) && !folder.starts_with(&state),
            "sync and local state overlap"
        );
        let local = state.join(hex(&Sha256::digest(folder.as_os_str().as_encoded_bytes())));
        create_directory(&local)?;
        let base = folder.join("MangooSync");
        create_directory(&base)?;
        let root = base.join("v1");
        create_directory(&root)?;
        Ok(Self { root, state: local })
    }

    pub fn check(&self) -> Result<()> {
        check_directory(self.root.parent().unwrap())?;
        check_directory(&self.root)?;
        ensure!(
            self.root.canonicalize()? == self.root,
            "sync folder changed"
        );
        Ok(())
    }

    fn path(&self, scope: &str, key: &str, create: bool) -> Result<PathBuf> {
        validate_key(key)?;
        self.check()?;
        let directory = self.root.join(namespace(scope)?);
        let bucket = directory.join(class(key));
        for part in [&directory, &bucket] {
            if create {
                create_directory(part)?;
            } else if part.try_exists()? {
                check_directory(part)?;
            }
        }
        Ok(bucket.join(file_name(key)))
    }

    pub fn head(&self, scope: &str, key: &str) -> Result<Option<Metadata>> {
        let path = self.path(scope, key, false)?;
        if !path.try_exists()? {
            return Ok(None);
        }
        let meta = inspect(&path)?;
        ensure!(meta.key == key, "object key mismatch");
        Ok(Some(meta))
    }

    pub fn get(
        &self,
        scope: &str,
        key: &str,
        range: Option<(u64, u64)>,
        limit: u64,
    ) -> Result<(Metadata, Vec<u8>)> {
        let mut file = open_file(&self.path(scope, key, false)?, false)?;
        let meta = Metadata::read(&mut file, false)?;
        ensure!(meta.key == key, "object key mismatch");
        let (start, end) = range.unwrap_or((0, meta.size));
        ensure!(
            start <= end && end <= meta.size && end - start <= limit,
            "invalid read range"
        );
        file.seek(SeekFrom::Start(meta.offset() + start))?;
        let mut bytes = vec![0; (end - start) as usize];
        file.read_exact(&mut bytes)?;
        if start == 0 && end == meta.size {
            ensure!(
                Sha256::digest(&bytes).as_slice() == meta.hash,
                "object integrity mismatch"
            );
        }
        Ok((meta, bytes))
    }

    fn existing(path: &Path, meta: &Metadata) -> Result<Value> {
        let mut file = open_file(path, false)?;
        let stored = Metadata::read(&mut file, false)?;
        ensure!(stored.key == meta.key, "object key mismatch");
        let mut digest = Sha256::new();
        io::copy(&mut file.take(MAX_OBJECT + 1), &mut digest)?;
        ensure!(
            digest.finalize().as_slice() == stored.hash,
            "stored object mismatch"
        );
        Ok(if stored.hash == meta.hash && stored.size == meta.size {
            json!({"status":"already_exists_matching","etag":hex(&stored.hash)})
        } else {
            json!({"status":"hash_conflict","remoteSha256":hex(&stored.hash)})
        })
    }

    pub fn put(&self, scope: &str, meta: &Metadata, mut input: impl Read) -> Result<Value> {
        let path = self.path(scope, &meta.key, true)?;
        if path.try_exists()? {
            return Self::existing(&path, meta);
        }
        let directory = path.parent().unwrap();
        let mut temp = tempfile::Builder::new()
            .prefix(if cfg!(windows) {
                "~syncthing~mangoo-"
            } else {
                ".syncthing.mangoo-"
            })
            .suffix(".tmp")
            .tempfile_in(directory)?;
        meta.write(temp.as_file_mut())?;
        let mut hash = Sha256::new();
        let mut buffer = [0u8; 64 * 1024];
        let mut size = 0;
        loop {
            let n = input.read(&mut buffer)?;
            if n == 0 {
                break;
            }
            size += n as u64;
            ensure!(size <= meta.size, "object too long");
            hash.update(&buffer[..n]);
            temp.write_all(&buffer[..n])?;
        }
        ensure!(
            size == meta.size && hash.finalize().as_slice() == meta.hash,
            "object digest mismatch"
        );
        temp.as_file().sync_all()?;
        match temp.persist_noclobber(&path) {
            Ok(_) => {
                #[cfg(unix)]
                File::open(directory)?.sync_all()?;
                Ok(json!({"status":"created","etag":hex(&meta.hash)}))
            }
            Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => Self::existing(&path, meta),
            Err(e) => Err(e.error.into()),
        }
    }

    fn upload_path(&self, scope: &str, id: &str) -> Result<PathBuf> {
        Ok(self
            .state
            .join(format!("{}-{}.upload", namespace(scope)?, namespace(id)?)))
    }

    pub fn begin(&self, scope: &str, meta: &Metadata) -> Result<Value> {
        let mut count = 0;
        for entry in fs::read_dir(&self.state)? {
            let path = entry?.path();
            if path.extension().is_some_and(|ext| ext == "upload") {
                if fs::symlink_metadata(&path)?
                    .modified()?
                    .elapsed()
                    .is_ok_and(|age| age.as_secs() > 7 * 86400)
                {
                    fs::remove_file(path)?;
                } else {
                    count += 1;
                }
            }
        }
        ensure!(count < MAX_UPLOADS, "upload limit reached");
        let id = Uuid::now_v7().to_string();
        let mut file = File::create_new(self.upload_path(scope, &id)?)?;
        meta.write(&mut file)?;
        file.sync_all()?;
        Ok(json!({"uploadId":id,"committedBytes":0}))
    }

    pub fn append(&self, scope: &str, id: &str, offset: u64, bytes: &[u8]) -> Result<Value> {
        let mut file = open_file(&self.upload_path(scope, id)?, true)?;
        let meta = Metadata::read(&mut file, true)?;
        ensure!(
            offset == file.metadata()?.len() - meta.offset()
                && offset + bytes.len() as u64 <= meta.size,
            "upload offset mismatch"
        );
        file.write_all(bytes)?;
        file.sync_data()?;
        Ok(json!({"committedBytes":offset + bytes.len() as u64}))
    }

    pub fn commit(&self, scope: &str, id: &str) -> Result<Value> {
        let path = self.upload_path(scope, id)?;
        let mut file = open_file(&path, false)?;
        let meta = Metadata::read(&mut file, false)?;
        let result = self.put(scope, &meta, file)?;
        fs::remove_file(path)?;
        Ok(result)
    }

    pub fn abort(&self, scope: &str, id: &str) -> Result<()> {
        let path = self.upload_path(scope, id)?;
        if path.try_exists()? {
            fs::remove_file(path)?;
        }
        Ok(())
    }
}
