use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};

pub const CONTROL: u8 = 1;
pub const BINARY: u8 = 2;
pub const END: u8 = 3;
pub const CREDIT: u8 = 4;

pub fn receive_host_stream(
    input: &mut impl Read,
    id: u64,
    declaration: (u64, [u8; 32]),
) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let mut bytes = Vec::with_capacity(declaration.0.min(8 * 1024 * 1024) as usize);
    let mut expected_sequence = 1u32;
    loop {
        let (kind, stream_id, sequence, payload) =
            read_frame(input)?.ok_or("stream ended early")?;
        if stream_id != id || sequence != expected_sequence {
            return Err("invalid stream sequence".into());
        }
        match kind {
            BINARY if (bytes.len() + payload.len()) as u64 <= declaration.0 => {
                bytes.extend(payload)
            }
            END => {
                if payload.len() != 40
                    || u64::from_le_bytes(payload[..8].try_into()?) != declaration.0
                    || payload[8..] != declaration.1
                    || bytes.len() as u64 != declaration.0
                    || Sha256::digest(&bytes).as_slice() != declaration.1
                {
                    return Err("invalid stream terminal".into());
                }
                return Ok(bytes);
            }
            _ => return Err("unexpected stream frame".into()),
        }
        expected_sequence += 1;
    }
}

pub fn send_plugin_stream(
    input: &mut impl Read,
    output: &mut impl Write,
    id: u64,
    bytes: &[u8],
) -> Result<(), Box<dyn std::error::Error>> {
    let digest: [u8; 32] = Sha256::digest(bytes).into();
    let open = json!({"wireVersion":1,"messageType":"request","requestId":uuid::Uuid::now_v7(),"method":"stream.open","deadlineMs":0,"bindingEpoch":null,"transportGeneration":null,"payload":{"streamId":id,"size":bytes.len(),"sha256":hex(&digest)}});
    write_response(output, &open)?;
    let (kind, credit_id, _, credit) = read_frame(input)?.ok_or("missing stream credit")?;
    if kind != CREDIT || credit_id != id || credit.len() != 8 {
        return Err("invalid stream credit".into());
    }
    let mut granted = u64::from_le_bytes(
        credit
            .as_slice()
            .try_into()
            .map_err(|_| "invalid stream credit")?,
    );
    let mut sequence = 1u32;
    let mut offset = 0usize;
    while offset < bytes.len() {
        if offset as u64 >= granted {
            let (kind, credit_id, _, credit) = read_frame(input)?.ok_or("missing stream credit")?;
            if kind != CREDIT || credit_id != id || credit.len() != 8 {
                return Err("invalid stream credit".into());
            }
            let next = u64::from_le_bytes(
                credit
                    .as_slice()
                    .try_into()
                    .map_err(|_| "invalid stream credit")?,
            );
            if next <= granted {
                return Err("non-advancing stream credit".into());
            }
            granted = next;
        }
        let end = bytes.len().min(offset + 1024 * 1024).min(granted as usize);
        write_frame(output, BINARY, id, sequence, &bytes[offset..end])?;
        offset = end;
        sequence += 1;
    }
    let mut end = Vec::with_capacity(40);
    end.extend_from_slice(&(bytes.len() as u64).to_le_bytes());
    end.extend_from_slice(&digest);
    write_frame(output, END, id, sequence, &end)?;
    Ok(())
}

pub fn parse_hash(value: &str) -> Result<[u8; 32], Box<dyn std::error::Error>> {
    if value.len() != 64 || !value.is_ascii() {
        return Err("invalid hash".into());
    }
    let mut hash = [0u8; 32];
    for (index, byte) in hash.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[index * 2..index * 2 + 2], 16)?;
    }
    Ok(hash)
}

pub fn read_frame(input: &mut impl Read) -> std::io::Result<Option<(u8, u64, u32, Vec<u8>)>> {
    let mut header = [0u8; 17];
    match input.read_exact(&mut header) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error),
    }
    let length = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
    if length > 4 * 1024 * 1024 {
        return Err(std::io::Error::other("oversize frame"));
    }
    let mut payload = vec![0u8; length];
    input.read_exact(&mut payload)?;
    Ok(Some((
        header[4],
        u64::from_le_bytes(header[5..13].try_into().unwrap()),
        u32::from_le_bytes(header[13..17].try_into().unwrap()),
        payload,
    )))
}

pub fn write_frame(
    output: &mut impl Write,
    kind: u8,
    stream_id: u64,
    sequence: u32,
    payload: &[u8],
) -> std::io::Result<()> {
    output.write_all(&(payload.len() as u32).to_le_bytes())?;
    output.write_all(&[kind])?;
    output.write_all(&stream_id.to_le_bytes())?;
    output.write_all(&sequence.to_le_bytes())?;
    output.write_all(payload)?;
    output.flush()
}

pub fn write_response(output: &mut impl Write, envelope: &Value) -> std::io::Result<()> {
    let payload = serde_json::to_vec(envelope).map_err(std::io::Error::other)?;
    write_frame(output, CONTROL, 0, 0, &payload)
}
pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|v| format!("{v:02x}")).collect()
}
