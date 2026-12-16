use super::*;
use std::fs;
use tempfile::TempDir;

const A: &str = "00000000-0000-7000-8000-000000000001";
const B: &str = "00000000-0000-7000-8000-000000000002";

fn open(tmp: &TempDir) -> Store {
    let path = tmp.path().join("shared");
    fs::create_dir_all(&path).unwrap();
    Store::open(&path, &tmp.path().join("local")).unwrap()
}
fn meta(key: &str, bytes: &[u8]) -> Metadata {
    Metadata::new(key, bytes.len() as u64, Sha256::digest(bytes).into()).unwrap()
}

#[test]
fn immutable_publication_checks_namespace_digest_and_ranges() {
    let tmp = TempDir::new().unwrap();
    let store = open(&tmp);
    let key = "segments/actor/42";
    let record = meta(key, b"sample");
    assert!(store.put(A, &record, &b"wrong!"[..]).is_err());
    assert!(store.head(A, key).unwrap().is_none());
    assert_eq!(
        store.put(A, &record, &b"sample"[..]).unwrap()["status"],
        "created"
    );
    assert_eq!(
        store.put(A, &record, &b"sample"[..]).unwrap()["status"],
        "already_exists_matching"
    );
    assert_eq!(
        store
            .put(A, &meta(key, b"conflict"), &b"conflict"[..])
            .unwrap()["status"],
        "hash_conflict"
    );
    assert!(store.head(B, key).unwrap().is_none());
    assert_eq!(store.get(A, key, Some((2, 5)), 3).unwrap().1, b"mpl");
    assert!(store.get(A, key, None, 5).is_err());
    assert!(store.get(A, key, Some((0, 8)), 10).is_err());
    assert!(store.head("../outside", key).is_err());
    assert!(store.head(A, "../bad").is_err());
    assert!(store.abort(A, "../../outside").is_err());
}

#[test]
fn upload_reopens_locally_and_publishes_only_after_verification() {
    let tmp = TempDir::new().unwrap();
    let store = open(&tmp);
    let record = meta("content/data/hash", b"payload");
    let id = store.begin(A, &record).unwrap()["uploadId"]
        .as_str()
        .unwrap()
        .to_owned();
    store.append(A, &id, 0, b"pay").unwrap();
    assert!(store.append(A, &id, 1, b"load").is_err());
    assert!(store.commit(A, &id).is_err());
    assert!(store.head(A, &record.key).unwrap().is_none());
    assert!(fs::read_dir(&store.root).unwrap().next().is_none());
    let store = open(&tmp);
    store.append(A, &id, 3, b"load").unwrap();
    assert_eq!(store.commit(A, &id).unwrap()["status"], "created");
    assert_eq!(store.get(A, &record.key, None, 7).unwrap().1, b"payload");
    let second = store.begin(B, &record).unwrap()["uploadId"]
        .as_str()
        .unwrap()
        .to_owned();
    store.abort(B, &second).unwrap();
    assert!(store.append(B, &second, 0, b"payload").is_err());
}

#[test]
fn two_devices_use_independent_persistent_cursors_and_discover_late_files() {
    let tmp = TempDir::new().unwrap();
    let first = open(&tmp);
    let second = Store::open(&tmp.path().join("shared"), &tmp.path().join("other-host")).unwrap();
    let mut index = index::Index::open(&second).unwrap();
    for (library, key) in [
        (A, "library-descriptor"),
        (B, "library-descriptor"),
        (A, "segments/z"),
    ] {
        first
            .put(library, &meta(key, b"item"), &b"item"[..])
            .unwrap();
    }
    let root = index
        .delta(&second, &json!({"scope":{"kind":"root"}}))
        .unwrap();
    assert_eq!(root["objects"].as_array().unwrap().len(), 2);
    assert!(root["objects"]
        .as_array()
        .unwrap()
        .iter()
        .all(|item| item["key"]
            .as_str()
            .unwrap()
            .ends_with("/library-descriptor")));
    let mut page = json!({"scope":{"kind":"library","namespace":A},"limit":1});
    let one = index.delta(&second, &page).unwrap();
    assert!(one["pageToken"].is_string() && one["completedCursor"].is_null());
    page["pageToken"] = one["pageToken"].clone();
    let two = index.delta(&second, &page).unwrap();
    assert_ne!(one["objects"], two["objects"]);
    assert!(two["pageToken"].is_null());
    page["pageToken"] = Value::Null;
    page["cursor"] = two["completedCursor"].clone();
    drop(index);
    let mut index = index::Index::open(&second).unwrap();
    assert_eq!(index.delta(&second, &page).unwrap()["objects"], json!([]));
    first
        .put(A, &meta("segments/a", b"late"), &b"late"[..])
        .unwrap();
    fs::write(
        first
            .root
            .join(A)
            .join("changes")
            .join("partial.sync-conflict-test.mgo"),
        b"ignored",
    )
    .unwrap();
    let late = index.delta(&second, &page).unwrap();
    assert_eq!(late["objects"][0]["key"], "segments/a");
    assert!(late["pageToken"].is_null());
    page["cursor"] = root["completedCursor"].clone();
    assert!(index.delta(&second, &page).is_err());
    assert!(!first.root.join("arrivals.sqlite").exists());
}

#[test]
fn refuses_local_database_overlap_and_linked_buckets() {
    let tmp = TempDir::new().unwrap();
    assert!(Store::open(tmp.path(), &tmp.path().join("private")).is_err());
    let store = open(&tmp);
    let outside = tmp.path().join("outside");
    fs::create_dir(&outside).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, store.root.join(A)).unwrap();
    #[cfg(windows)]
    if std::os::windows::fs::symlink_dir(&outside, store.root.join(A)).is_err() {
        return;
    }
    assert!(store.put(A, &meta("file", b"item"), &b"item"[..]).is_err());
    assert!(fs::read_dir(outside).unwrap().next().is_none());
}
