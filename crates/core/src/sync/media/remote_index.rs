use super::format::IndexShardEntryV1;
use crate::{
    db::writer::DbWriter,
    sync::provider::{SyncProvider, TransportContext},
};
use anyhow::Context;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use std::collections::BTreeMap;

struct PendingManifest {
    hash: [u8; 32],
    pack: [u8; 32],
    offset: u64,
    length: u64,
    bytes: u64,
}

fn pending_manifest(connection: &Connection) -> anyhow::Result<Option<PendingManifest>> {
    Ok(connection.query_row(
        "SELECT manifest_hash,manifest_pack_hash,pack_offset,record_length,byte_length
         FROM media_manifests WHERE remote_index_pending=1 ORDER BY updated_at,manifest_hash LIMIT 1",
        [],
        |row| Ok(PendingManifest {
            hash: row.get(0)?, pack: row.get(1)?, offset: row.get(2)?, length: row.get(3)?, bytes: row.get(4)?,
        }),
    ).optional()?)
}

// A segment carries a manifest locator, not the pack and chunk inventory needed
// by the next device. Recover it even if this device skips the original file.
pub(super) async fn recover_next(
    writer: &DbWriter,
    provider: &dyn SyncProvider,
    context: &TransportContext,
) -> anyhow::Result<()> {
    let Some(pending) = writer
        .write(|db| pending_manifest(db.connection_for_fsops()))
        .await?
    else {
        return Ok(());
    };
    let epoch = uuid::Uuid::parse_str(&context.binding_epoch)?;
    let manifest = super::recovery::fetch_manifest(
        provider,
        context,
        pending.hash,
        pending.pack,
        pending.offset,
        pending.length,
    )
    .await?;
    if manifest.byte_length != pending.bytes {
        anyhow::bail!("remote manifest file length mismatch");
    }
    let mut packs = BTreeMap::new();
    let mut entries = Vec::with_capacity(manifest.chunks.len() + 1);
    for (kind, hash, pack, offset, length) in std::iter::once((
        "manifest",
        super::hex_hash(&pending.hash),
        super::hex_hash(&pending.pack),
        pending.offset,
        pending.length,
    ))
    .chain(manifest.chunks.into_iter().map(|chunk| {
        (
            "chunk",
            chunk.chunk_sha256,
            chunk.pack_sha256,
            chunk.pack_offset,
            chunk.byte_length,
        )
    })) {
        let pack_hash = super::parse_hash(&pack)?;
        let (key, cap) = if kind == "manifest" {
            (
                super::manifest_object_key(&pack_hash),
                super::MANIFEST_PACK_MAX_BYTES,
            )
        } else {
            (
                super::data_object_key(&pack_hash),
                super::DATA_PACK_MAX_BYTES,
            )
        };
        let object_length = match packs.get(&key) {
            Some(size) => *size,
            None => {
                let object = provider
                    .object_head(context, &key)
                    .await
                    .map_err(anyhow::Error::new)?
                    .context("remote media pack has not arrived")?;
                if object.key != key || object.sha256 != pack_hash || object.size > cap {
                    anyhow::bail!("remote media pack identity mismatch");
                }
                packs.insert(key.clone(), object.size);
                object.size
            }
        };
        if offset
            .checked_add(length)
            .is_none_or(|end| end > object_length)
        {
            anyhow::bail!("remote media record exceeds its pack");
        }
        entries.push((
            kind,
            IndexShardEntryV1 {
                hash,
                object_key: key,
                object_hash: pack,
                object_length,
                offset,
                length,
            },
        ));
    }
    let content = super::parse_hash(&manifest.content_sha256)?;
    writer.write_authoritative(move |db| {
        let transaction = db.connection_for_fsops().unchecked_transaction()?;
        let current = transaction.execute(
            "UPDATE media_manifests SET content_hash=?1 WHERE remote_index_pending=1 AND manifest_hash=?2
             AND manifest_pack_hash=?3 AND pack_offset=?4 AND record_length=?5 AND byte_length=?6
             AND (content_hash=zeroblob(32) OR content_hash=?1)
             AND EXISTS(SELECT 1 FROM sync_local_state WHERE singleton=1 AND active_binding_epoch=?7)",
            params![content.as_slice(),pending.hash.as_slice(),pending.pack.as_slice(),pending.offset,
                pending.length,pending.bytes,epoch.as_bytes().as_slice()],
        )?;
        if current == 1 {
            let now = super::worker::unix_timestamp_millis();
            for (kind, entry) in &entries {
                record_locator(&transaction,kind,entry,now)?;
            }
            transaction.commit()?;
        }
        Ok(())
    }).await
}

pub(crate) fn record_locator(
    transaction: &Transaction<'_>,
    kind: &str,
    entry: &IndexShardEntryV1,
    now: i64,
) -> anyhow::Result<()> {
    let object_hash = super::parse_hash(&entry.object_hash)?;
    let identity_hash = super::parse_hash(&entry.hash)?;
    let object_kind = if kind == "chunk" {
        "data-pack"
    } else {
        "manifest-pack"
    };
    transaction.execute(
        "INSERT INTO media_remote_objects(object_hash,object_kind,object_key,byte_length,receipt_generation,state,updated_at)
         VALUES (?1,?2,?3,?4,0,'remote',?5) ON CONFLICT(object_hash) DO NOTHING",
        params![object_hash.as_slice(),object_kind,entry.object_key,entry.object_length,now],
    )?;
    let pack = transaction.execute(
        "INSERT INTO media_packs(pack_hash,object_key,byte_length,state,created_at,updated_at) VALUES (?1,?2,?3,'remote',?4,?4)
         ON CONFLICT(pack_hash) DO UPDATE SET updated_at=excluded.updated_at
         WHERE media_packs.object_key=excluded.object_key AND media_packs.byte_length=excluded.byte_length",
        params![object_hash.as_slice(),entry.object_key,entry.object_length,now],
    )?;
    if pack != 1 {
        anyhow::bail!("conflicting remote pack locator");
    }
    if kind == "chunk" {
        let written = transaction.execute(
            "INSERT INTO media_chunks(chunk_hash,byte_length,pack_hash,pack_offset,state,created_at,updated_at)
             VALUES (?1,?2,?3,?4,'remote',?5,?5) ON CONFLICT(chunk_hash) DO UPDATE SET
             pack_hash=excluded.pack_hash,pack_offset=excluded.pack_offset,updated_at=excluded.updated_at
             WHERE media_chunks.byte_length=excluded.byte_length AND (media_chunks.pack_hash IS NULL
               OR (media_chunks.pack_hash=excluded.pack_hash AND media_chunks.pack_offset=excluded.pack_offset))",
            params![identity_hash.as_slice(),entry.length,object_hash.as_slice(),entry.offset,now],
        )?;
        if written != 1 {
            anyhow::bail!("conflicting remote chunk locator");
        }
    } else {
        transaction.execute(
            "UPDATE media_manifests SET manifest_pack_hash=?1,pack_offset=?2,record_length=?3,
             state='remote',remote_index_pending=0,updated_at=?4 WHERE manifest_hash=?5",
            params![
                object_hash.as_slice(),
                entry.offset,
                entry.length,
                now,
                identity_hash.as_slice()
            ],
        )?;
    }
    Ok(())
}
