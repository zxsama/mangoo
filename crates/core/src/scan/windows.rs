use std::fs::OpenOptions;
use std::io;
use std::mem::{offset_of, size_of};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Component, Path, Prefix};
use windows_sys::Win32::Foundation::ERROR_NO_MORE_FILES;
use windows_sys::Win32::Storage::FileSystem::{
    FileIdBothDirectoryInfo, GetDriveTypeW, GetFileInformationByHandle,
    GetFileInformationByHandleEx, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_ID_BOTH_DIR_INFO, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
    FILE_SHARE_READ, FILE_SHARE_WRITE,
};

pub fn is_remote(root: &Path) -> bool {
    let Some(Component::Prefix(prefix)) = root.components().next() else {
        return false;
    };
    match prefix.kind() {
        Prefix::UNC(..) | Prefix::VerbatimUNC(..) => true,
        Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => {
            let path = [u16::from(drive), b':' as u16, b'\\' as u16, 0];
            const DRIVE_REMOTE: u32 = 4;
            unsafe { GetDriveTypeW(path.as_ptr()) == DRIVE_REMOTE }
        }
        _ => false,
    }
}

fn seconds(time: i64) -> Option<i64> {
    (time / 10_000_000)
        .checked_sub(11_644_473_600)
        .filter(|v| *v >= 0)
}

// A network directory query includes the same file index and change times as
// the per-file handle queries. Unsupported servers fall back to normal observation.
pub fn visit(
    directory: &Path,
    mut accept: impl FnMut(&Path, super::DirectoryEntry) -> anyhow::Result<()>,
) -> anyhow::Result<bool> {
    let file = OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(directory)?;
    let handle = file.as_raw_handle();
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 {
        return Ok(false);
    }
    anyhow::ensure!(
        info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
        "directory changed during scan"
    );
    let mut buffer = vec![0u64; 8192];
    let len = size_of_val(buffer.as_slice());
    let mut started = false;
    loop {
        if unsafe {
            GetFileInformationByHandleEx(
                handle,
                FileIdBothDirectoryInfo,
                buffer.as_mut_ptr().cast(),
                len as u32,
            )
        } == 0
        {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) {
                return Ok(true);
            }
            if !started {
                return Ok(false);
            }
            return Err(error.into());
        }
        started = true;
        let mut offset = 0;
        loop {
            anyhow::ensure!(
                offset % 8 == 0 && len - offset >= size_of::<FILE_ID_BOTH_DIR_INFO>(),
                "invalid directory record"
            );
            // The API requires 8-byte alignment. Bound both the fixed header and
            // the trailing UTF-16 name to this record before reading either.
            let entry = unsafe {
                &*buffer
                    .as_ptr()
                    .add(offset / 8)
                    .cast::<FILE_ID_BOTH_DIR_INFO>()
            };
            let next = entry.NextEntryOffset as usize;
            let record_len = if next == 0 { len - offset } else { next };
            let name_len = entry.FileNameLength as usize;
            let name_start = offset_of!(FILE_ID_BOTH_DIR_INFO, FileName);
            anyhow::ensure!(
                record_len <= len - offset
                    && name_len % 2 == 0
                    && name_len > 0
                    && name_start + name_len <= record_len,
                "invalid directory name"
            );
            if entry.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
                let units = unsafe {
                    std::slice::from_raw_parts(
                        buffer
                            .as_ptr()
                            .cast::<u8>()
                            .add(offset + name_start)
                            .cast::<u16>(),
                        name_len / 2,
                    )
                };
                let name = String::from_utf16(units)?;
                if name != "." && name != ".." {
                    anyhow::ensure!(
                        Path::new(&name).file_name() == Some(name.as_ref()) && !name.contains('\0'),
                        "unsupported relative file name"
                    );
                    let item = if entry.FileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
                        let identity = (entry.FileId != 0).then(|| {
                            format!(
                                "windows:{}:{}",
                                info.dwVolumeSerialNumber, entry.FileId as u64
                            )
                        });
                        super::DirectoryEntry::Folder(seconds(entry.LastWriteTime), identity)
                    } else {
                        let observation = (entry.FileId != 0
                            && entry.ChangeTime > 0
                            && entry.LastWriteTime > 0
                            && entry.EndOfFile >= 0)
                            .then(|| {
                                let stamp = [
                                    entry.EndOfFile.to_le_bytes(),
                                    entry.LastWriteTime.to_le_bytes(),
                                    entry.ChangeTime.to_le_bytes(),
                                ]
                                .concat();
                                super::EntryInfo {
                                    identity: format!(
                                        "windows:{}:{}",
                                        info.dwVolumeSerialNumber, entry.FileId as u64
                                    ),
                                    size: entry.EndOfFile,
                                    mtime: seconds(entry.LastWriteTime).unwrap_or(0),
                                    ctime: seconds(entry.CreationTime),
                                    stamp,
                                }
                            });
                        super::DirectoryEntry::File(observation)
                    };
                    accept(&directory.join(name), item)?;
                }
            }
            if next == 0 {
                break;
            }
            offset += next;
        }
    }
}
