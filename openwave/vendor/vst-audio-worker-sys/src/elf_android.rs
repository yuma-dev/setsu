//! Distinguishes Android/bionic ELF plugins from glibc Linux plugins before dlopen.
use std::{
    fs::File,
    io::{self, Read},
    path::Path,
};

#[derive(Clone, Copy)]
struct Segment {
    kind: u32,
    offset: u64,
    virtual_address: u64,
    file_size: u64,
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid ELF program headers")
}

fn glibc() -> io::Error {
    io::Error::new(
        io::ErrorKind::Unsupported,
        "glibc Linux plugin needs the Linux worker tier",
    )
}

fn u16_at(data: &[u8], offset: usize) -> io::Result<u16> {
    Ok(u16::from_le_bytes(
        data.get(offset..offset + 2)
            .and_then(|part| part.try_into().ok())
            .ok_or_else(invalid)?,
    ))
}

fn u32_at(data: &[u8], offset: usize) -> io::Result<u32> {
    Ok(u32::from_le_bytes(
        data.get(offset..offset + 4)
            .and_then(|part| part.try_into().ok())
            .ok_or_else(invalid)?,
    ))
}

fn u64_at(data: &[u8], offset: usize) -> io::Result<u64> {
    Ok(u64::from_le_bytes(
        data.get(offset..offset + 8)
            .and_then(|part| part.try_into().ok())
            .ok_or_else(invalid)?,
    ))
}

fn file_bytes(path: &Path, offset: u64, length: usize) -> io::Result<Vec<u8>> {
    const MAX_INSPECTED_OFFSET: u64 = 64 * 1024 * 1024;
    let end = offset.checked_add(length as u64).ok_or_else(invalid)?;
    if end > MAX_INSPECTED_OFFSET {
        return Err(invalid());
    }
    let mut file = File::open(path)?;
    let mut remaining = offset;
    let mut scratch = [0u8; 8192];
    while remaining != 0 {
        let count = file.read(&mut scratch[..usize::try_from(remaining.min(8192)).unwrap()])?;
        if count == 0 {
            return Err(invalid());
        }
        remaining -= count as u64;
    }
    let mut result = vec![0; length];
    if let Err(error) = file.read_exact(&mut result) {
        return if error.kind() == io::ErrorKind::UnexpectedEof {
            Err(invalid())
        } else {
            Err(error)
        };
    }
    Ok(result)
}

pub(crate) fn ensure_bionic(path: &Path) -> io::Result<()> {
    const PT_LOAD: u32 = 1;
    const PT_DYNAMIC: u32 = 2;
    const PT_INTERP: u32 = 3;
    const DT_NULL: u64 = 0;
    const DT_NEEDED: u64 = 1;
    const DT_STRTAB: u64 = 5;
    const DT_STRSZ: u64 = 10;

    let header = file_bytes(path, 0, 64)?;
    if header.get(..4) != Some(b"\x7fELF") || header.get(5) != Some(&1) {
        return Err(invalid());
    }
    let class = *header.get(4).ok_or_else(invalid)?;
    let (program_offset, entry_size, count) = match class {
        1 => (
            u64::from(u32_at(&header, 28)?),
            usize::from(u16_at(&header, 42)?),
            usize::from(u16_at(&header, 44)?),
        ),
        2 => (
            u64_at(&header, 32)?,
            usize::from(u16_at(&header, 54)?),
            usize::from(u16_at(&header, 56)?),
        ),
        _ => return Err(invalid()),
    };
    let minimum_entry = if class == 1 { 32 } else { 56 };
    if count > 256 || (count != 0 && entry_size < minimum_entry) {
        return Err(invalid());
    }
    let table = file_bytes(
        path,
        program_offset,
        entry_size.checked_mul(count).ok_or_else(invalid)?,
    )?;
    let mut segments = Vec::with_capacity(count);
    for entry in table.chunks_exact(entry_size) {
        segments.push(if class == 1 {
            Segment {
                kind: u32_at(entry, 0)?,
                offset: u64::from(u32_at(entry, 4)?),
                virtual_address: u64::from(u32_at(entry, 8)?),
                file_size: u64::from(u32_at(entry, 16)?),
            }
        } else {
            Segment {
                kind: u32_at(entry, 0)?,
                offset: u64_at(entry, 8)?,
                virtual_address: u64_at(entry, 16)?,
                file_size: u64_at(entry, 32)?,
            }
        });
    }
    for segment in segments.iter().filter(|segment| segment.kind == PT_INTERP) {
        let length = usize::try_from(segment.file_size.min(512)).map_err(|_| invalid())?;
        let interpreter = file_bytes(path, segment.offset, length)?;
        if interpreter
            .windows(b"ld-linux".len())
            .any(|part| part == b"ld-linux")
        {
            return Err(glibc());
        }
    }
    let Some(dynamic) = segments.iter().find(|segment| segment.kind == PT_DYNAMIC) else {
        return Ok(());
    };
    let entry_size = if class == 1 { 8 } else { 16 };
    if dynamic.file_size > 1024 * 1024 || dynamic.file_size % entry_size as u64 != 0 {
        return Err(invalid());
    }
    let entries = file_bytes(
        path,
        dynamic.offset,
        usize::try_from(dynamic.file_size).map_err(|_| invalid())?,
    )?;
    let mut string_address = None;
    let mut string_size = None;
    let mut needed = Vec::new();
    for entry in entries.chunks_exact(entry_size) {
        let (tag, value) = if class == 1 {
            (u64::from(u32_at(entry, 0)?), u64::from(u32_at(entry, 4)?))
        } else {
            (u64_at(entry, 0)?, u64_at(entry, 8)?)
        };
        match tag {
            DT_NULL => break,
            DT_NEEDED => needed.push(value),
            DT_STRTAB => string_address = Some(value),
            DT_STRSZ => string_size = Some(value),
            _ => {}
        }
    }
    if needed.is_empty() {
        return Ok(());
    }
    let string_address = string_address.ok_or_else(invalid)?;
    let string_size = string_size
        .filter(|size| *size <= 16 * 1024 * 1024)
        .ok_or_else(invalid)?;
    let load = segments
        .iter()
        .filter(|segment| segment.kind == PT_LOAD)
        .find(|segment| {
            string_address >= segment.virtual_address
                && string_address - segment.virtual_address < segment.file_size
        })
        .ok_or_else(invalid)?;
    let string_offset = load
        .offset
        .checked_add(string_address - load.virtual_address)
        .ok_or_else(invalid)?;
    for needed_offset in needed {
        if needed_offset >= string_size {
            return Err(invalid());
        }
        let available =
            usize::try_from((string_size - needed_offset).min(512)).map_err(|_| invalid())?;
        let name = file_bytes(path, string_offset + needed_offset, available)?;
        let name = &name[..name
            .iter()
            .position(|byte| *byte == 0)
            .ok_or_else(invalid)?];
        if name == b"libc.so.6" {
            return Err(glibc());
        }
    }
    Ok(())
}
