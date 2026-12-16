mod index;
mod store;

use anyhow::{ensure, Context, Result};
use mangoo_provider_wire::{
    hex, parse_hash, read_frame, receive_host_stream, send_plugin_stream, write_frame,
    write_response, CONTROL, CREDIT,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::Path;
use store::{Metadata, Store, MAX_OBJECT};

const ID: &str = "com.mangoo.syncthing";

fn field<'a>(payload: &'a Value, name: &str) -> Result<&'a str> {
    payload[name].as_str().context("missing text field")
}
fn number(payload: &Value, name: &str) -> Result<u64> {
    payload[name].as_u64().context("missing numeric field")
}
fn digest(payload: &Value) -> Result<[u8; 32]> {
    parse_hash(field(payload, "sha256")?).map_err(|_| anyhow::anyhow!("invalid digest"))
}

fn error_response(error: &anyhow::Error) -> Value {
    let (code, retryable, detail) = match error.downcast_ref::<io::Error>().map(|e| e.kind()) {
        Some(io::ErrorKind::NotFound) => ("not_found", true, "Waiting for the sync file to arrive"),
        Some(io::ErrorKind::PermissionDenied) => (
            "permission_denied",
            true,
            "Sync directory is not accessible",
        ),
        Some(_) => (
            "unavailable",
            true,
            "Sync storage is temporarily unavailable",
        ),
        _ if error.to_string() == "cursor-reset" => ("cursor_reset", true, "Local index changed"),
        _ => (
            "precondition_failed",
            false,
            "Invalid or incomplete sync object",
        ),
    };
    json!({"code":code,"retryable":retryable,"detail":detail})
}

fn run(mut input: impl Read, mut output: impl Write, store: Store) -> Result<()> {
    let mut index = index::Index::open(&store)?;
    let mut incoming = HashMap::new();
    let mut next = 2u64;
    let mut account = None;
    while let Some((kind, stream, seq, payload)) = read_frame(&mut input)? {
        ensure!(
            kind == CONTROL && stream == 0 && seq == 0,
            "unexpected frame"
        );
        let mut envelope: Value = serde_json::from_slice(&payload)?;
        if envelope["messageType"] == "cancel" {
            continue;
        }
        let method = field(&envelope, "method")?.to_owned();
        let req = &envelope["payload"];
        ensure!(
            account.is_some() || method == "runtime.hello",
            "handshake required"
        );
        if method == "stream.open" {
            let id = number(req, "streamId")?;
            let size = number(req, "size")?;
            ensure!(
                id % 2 == 1 && size <= MAX_OBJECT && incoming.len() < 4,
                "invalid stream"
            );
            ensure!(
                incoming.insert(id, (size, digest(req)?)).is_none(),
                "duplicate stream"
            );
            write_frame(&mut output, CREDIT, id, 0, &size.to_le_bytes())?;
            continue;
        }
        let upload = if matches!(method.as_str(), "object.put_immutable" | "upload.write") {
            let id = number(req, "streamId")?;
            let declaration = incoming.remove(&id).context("undeclared stream")?;
            Some(
                receive_host_stream(&mut input, id, declaration)
                    .map_err(|_| anyhow::anyhow!("invalid stream"))?,
            )
        } else {
            None
        };
        let response = (|| -> Result<Value> {
            let scope = || field(req, "namespace");
            let key = || field(req, "key");
            let upload_id = || field(req, "uploadId");
            match method.as_str() {
                "runtime.hello" => {
                    ensure!(
                        account.is_none() && req["pluginId"] == ID,
                        "invalid handshake"
                    );
                    account = Some(field(req, "accountUuid")?.to_owned());
                    Ok(
                        json!({"nonce":req["nonce"],"wireVersion":1,"pluginId":ID,"version":req["version"],
                        "accountUuid":account,"capabilities":["sync-provider.v1"],"methodVersions":req["methodVersions"],"limits":req["limits"]}),
                    )
                }
                "describe" => Ok(
                    json!({"pluginId":ID,"accountUuid":account,"capabilities":["sync-provider.v1"],"maxObjectBytes":MAX_OBJECT}),
                ),
                "health" => Ok(json!({"ready":store.check().is_ok(),"detail":null})),
                "auth.status" => Ok(
                    json!({"authenticated":store.check().is_ok(),"accountDisplayName":"Syncthing","accountKind":"sync-folder",
                    "stableAccountIdentity":hex(&Sha256::digest(store.root.as_os_str().as_encoded_bytes()))}),
                ),
                "diagnostics" => Ok(
                    json!({"format":1,"storage":"shared-folder","available":store.check().is_ok()}),
                ),
                "auth.cancel" | "shutdown" => Ok(Value::Null),
                "delta.list" => index.delta(&store, req),
                "object.head" => Ok(store
                    .head(scope()?, key()?)?
                    .map_or(Value::Null, |meta| meta.json())),
                "object.get" | "object.get_range" => {
                    let range = if method == "object.get_range" {
                        Some((number(req, "start")?, number(req, "end")?))
                    } else {
                        None
                    };
                    let (meta, bytes) =
                        store.get(scope()?, key()?, range, number(req, "maxBytes")?)?;
                    let id = next;
                    next += 2;
                    send_plugin_stream(&mut input, &mut output, id, &bytes)
                        .map_err(|_| anyhow::anyhow!("download interrupted"))?;
                    Ok(match range {
                        Some((start, end)) => {
                            json!({"metadata":meta.json(),"streamId":id,"responseStart":start,"responseEnd":end,"wholeObject":false})
                        }
                        None => json!({"metadata":meta.json(),"streamId":id}),
                    })
                }
                "object.put_immutable" => {
                    let bytes = upload.context("upload missing")?;
                    let meta = Metadata::new(key()?, bytes.len() as u64, digest(req)?)?;
                    ensure!(
                        Sha256::digest(&bytes).as_slice() == meta.hash,
                        "invalid upload"
                    );
                    store.put(scope()?, &meta, &bytes[..])
                }
                "upload.begin" => store.begin(
                    scope()?,
                    &Metadata::new(key()?, number(req, "size")?, digest(req)?)?,
                ),
                "upload.write" => store.append(
                    scope()?,
                    upload_id()?,
                    number(req, "offset")?,
                    &upload.context("upload missing")?,
                ),
                "upload.commit" => store.commit(scope()?, upload_id()?),
                "upload.abort" => {
                    store.abort(scope()?, upload_id()?)?;
                    Ok(Value::Null)
                }
                _ => anyhow::bail!("unsupported method"),
            }
        })();
        let (message, payload) = match response {
            Ok(value) => ("response", value),
            Err(error) => ("error", error_response(&error)),
        };
        envelope["messageType"] = json!(message);
        envelope["payload"] = payload;
        write_response(&mut output, &envelope)?;
        if method == "shutdown" {
            break;
        }
    }
    Ok(())
}

fn main() -> Result<()> {
    let config: Value = serde_json::from_str(&std::env::var("MANGOO_PLUGIN_CONFIGURATION")?)?;
    let state = std::env::var_os("MANGOO_PLUGIN_STATE_DIR").context("missing provider state")?;
    let store = Store::open(Path::new(field(&config, "folder")?), Path::new(&state))
        .map_err(|_| anyhow::anyhow!("Syncthing folder is unavailable or overlaps local state"))?;
    run(io::stdin().lock(), io::stdout().lock(), store)
}

#[cfg(test)]
mod tests;
