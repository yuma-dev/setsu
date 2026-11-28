//! cargo run --release -p clipdip-core --example analysis_check -- <out.mp4> <a.wav> [b.wav ...]
//! runs the save-time listen on wav files and writes the sidecar for out.mp4
fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (mp4, wavs) = args.split_first().expect("usage: <out.mp4> <a.wav> ...");
    let inputs: Vec<_> = wavs
        .iter()
        .map(|w| clipdip_core::clip_analysis::TrackInput { wav: std::path::Path::new(w), offset_secs: 0.0 })
        .collect();
    let started = std::time::Instant::now();
    let analysis = clipdip_core::clip_analysis::analyze(&inputs, inputs.len() >= 2)?.expect("tracks do not sum");
    let took = started.elapsed();
    let path = clipdip_core::clip_analysis::write(std::path::Path::new(mp4), analysis)?;
    println!("{} in {} ms", path.display(), took.as_millis());
    Ok(())
}
