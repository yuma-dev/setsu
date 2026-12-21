fn main() {
    let mut args = std::env::args_os().skip(1);
    if args.next().is_some_and(|mode| mode == "--export-wave-link-vst2") {
        if let Err(error) = export_vst2(args) {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    openwave::realtime::configure_process_for_audio(true);
    vst_audio_worker_runtime::host::main();
}

fn export_vst2(
    mut args: impl Iterator<Item = std::ffi::OsString>,
) -> Result<(), Box<dyn std::error::Error>> {
    use std::{
        io::{Read, Write},
        path::PathBuf,
    };
    use vst_audio_worker_sys::plugin::Vst2Plugin;

    let plugin = PathBuf::from(args.next().ok_or("Missing VST2 library")?);
    let id = args
        .next()
        .and_then(|value| u32::from_str_radix(value.to_str()?, 16).ok())
        .ok_or("Missing VST2 plug-in ID")?;
    let state = PathBuf::from(args.next().ok_or("Missing VST2 state path")?);
    let output = PathBuf::from(args.next().ok_or("Missing VST2 bank path")?);
    let mut bytes = Vec::new();
    std::fs::File::open(state)?.take(1024 * 1024 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > 1024 * 1024 {
        return Err("The VST2 state exceeds 1 MiB".into());
    }
    let mut class = [0; 16];
    class[..4].copy_from_slice(b"VST2");
    class[4..8].copy_from_slice(&id.to_be_bytes());
    let mut plugin = Vst2Plugin::load_class(&plugin, Some(class))?;
    let info = plugin.info();
    plugin.configure(48_000, 512, info.inputs, info.outputs)?;
    plugin.set_state(&bytes)?;
    let bank = plugin.export_vst2_bank()?;
    std::fs::File::create_new(output)?.write_all(&bank)?;
    Ok(())
}
