use super::{unix_timestamp_millis, Database, MediaRecord};
use crate::sync::capture::{capture_catalog_mutation_if_initialized, entity_uuid, MutationOrigin};
use crate::sync::types::Operation;
use crate::thumbnails::{GeneratedThumbnail, MAX_COVER_BYTES};
use anyhow::{ensure, Context};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageDecoder, ImageFormat};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(crate) const FIELD: &str = "custom-thumbnail.webp.v1";

pub(crate) fn operation(data: Option<&[u8]>) -> Operation {
    Operation::SetField {
        field: FIELD.into(),
        value: data
            .map(|bytes| Value::String(STANDARD.encode(bytes)))
            .unwrap_or(Value::Null),
    }
}

impl Database {
    pub(crate) fn set_custom_thumbnail(
        &self,
        file_id: i64,
        cover: Option<GeneratedThumbnail>,
    ) -> anyhow::Result<Option<MediaRecord>> {
        let tx = Transaction::new_unchecked(&self.connection, TransactionBehavior::Immediate)?;
        let row: Option<(Vec<u8>, Option<String>)> = tx
            .query_row(
                "SELECT f.asset_uuid,c.version FROM files f JOIN roots r ON r.id=f.root_id
             LEFT JOIN custom_thumbnails c ON c.file_id=f.id
             WHERE f.id=?1 AND f.status='active' AND r.enabled=1",
                [file_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((asset, current)) = row else {
            return Ok(None);
        };
        let version = cover.as_ref().map(|cover| digest(&cover.data));
        if current != version {
            let change = capture_catalog_mutation_if_initialized(
                &tx,
                MutationOrigin::LocalApi,
                entity_uuid(&asset)?,
                operation(cover.as_ref().map(|cover| cover.data.as_slice())),
            )?;
            // A captured field is already materialized from its winning event.
            if change.and_then(|capture| capture.event_uuid).is_none() {
                match cover {
                    Some(cover) => write(&tx, file_id, &cover.data, cover.width, cover.height)?,
                    None => remove(&tx, file_id)?,
                }
            }
        }
        let updated = self.get_media(file_id)?;
        tx.commit()?;
        Ok(updated)
    }
}

fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

fn write(
    tx: &Transaction<'_>,
    file_id: i64,
    bytes: &[u8],
    width: i64,
    height: i64,
) -> anyhow::Result<()> {
    tx.execute(
        "INSERT INTO custom_thumbnails(file_id, version, width, height, byte_size, updated_at, data)
         VALUES(?1,?2,?3,?4,?5,?6,?7)
         ON CONFLICT(file_id) DO UPDATE SET version=excluded.version, width=excluded.width,
             height=excluded.height, byte_size=excluded.byte_size, updated_at=excluded.updated_at,
             data=excluded.data WHERE custom_thumbnails.version<>excluded.version",
        params![file_id,digest(bytes),width,height,bytes.len() as i64,unix_timestamp_millis(),bytes],
    )?;
    Ok(())
}

fn remove(tx: &Transaction<'_>, file_id: i64) -> anyhow::Result<()> {
    tx.execute("DELETE FROM custom_thumbnails WHERE file_id=?1", [file_id])?;
    Ok(())
}

fn decode(value: &Value) -> anyhow::Result<(Vec<u8>, u32, u32)> {
    let text = value.as_str().context("expected a WebP cover")?;
    ensure!(
        text.len() <= MAX_COVER_BYTES.div_ceil(3) * 4,
        "cover too large"
    );
    let bytes = STANDARD.decode(text)?;
    ensure!(
        bytes.len() <= MAX_COVER_BYTES && image::guess_format(&bytes)? == ImageFormat::WebP,
        "invalid cover"
    );
    let decoder = image::codecs::webp::WebPDecoder::new(std::io::Cursor::new(&bytes))?;
    let (width, height) = decoder.dimensions();
    ensure!(
        (1..=640).contains(&width) && (1..=640).contains(&height) && !decoder.has_animation(),
        "invalid cover dimensions"
    );
    image::DynamicImage::from_decoder(decoder)?;
    Ok((bytes, width, height))
}

pub(crate) fn apply(tx: &Transaction<'_>, file_id: i64, value: &Value) -> anyhow::Result<()> {
    if value.is_null() {
        return remove(tx, file_id);
    }
    let (bytes, width, height) = decode(value)?;
    write(tx, file_id, &bytes, width.into(), height.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_thumbnail_sync_field_is_bounded_and_validated() {
        let mut input = image::RgbaImage::new(640, 640);
        let mut byte = 12345u32;
        for channel in input.as_mut() {
            byte = byte.wrapping_mul(1664525).wrapping_add(1013904223);
            *channel = (byte >> 24) as u8;
        }
        let mut png = std::io::Cursor::new(Vec::new());
        input.write_to(&mut png, ImageFormat::Png).unwrap();
        let cover = crate::thumbnails::custom_thumbnail(png.get_ref()).unwrap();
        let op = operation(Some(&cover.data));
        assert!(
            serde_json::to_vec(&op).unwrap().len() + 2048 < crate::sync::codec::MAX_EVENT_BYTES
        );
        let Operation::SetField { value, .. } = op else {
            panic!()
        };
        let (bytes, width, height) = decode(&value).unwrap();
        assert_eq!(bytes, cover.data);
        assert_eq!((width as i64, height as i64), (cover.width, cover.height));
        assert!(decode(&Value::String(STANDARD.encode(b"not a picture"))).is_err());
        assert!(decode(&Value::String("x".repeat(MAX_COVER_BYTES * 2))).is_err());
    }
}
