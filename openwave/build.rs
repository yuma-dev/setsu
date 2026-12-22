use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    println!("cargo::rerun-if-changed=assets/openwave.ico");

    let slint_cfg = slint_build::CompilerConfiguration::new()
        .with_style("fluent".into())
        .with_bundled_translations("ui/lang");
    println!("cargo::rerun-if-changed=ui/lang");
    slint_build::compile_with_config("ui/app.slint", slint_cfg)
        .expect("failed to compile ui/app.slint");

    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    let manifest_dir =
        PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let icon_path = manifest_dir.join("assets").join("openwave.ico");
    assert!(icon_path.is_file(), "missing application icon at {}", icon_path.display());

    let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    let rc = find_resource_compiler()
        .expect("could not find Windows resource compiler (rc.exe or llvm-rc.exe)");

    let major: u16 = env::var("CARGO_PKG_VERSION_MAJOR").unwrap_or_default().parse().unwrap_or(0);
    let minor: u16 = env::var("CARGO_PKG_VERSION_MINOR").unwrap_or_default().parse().unwrap_or(0);
    let patch: u16 = env::var("CARGO_PKG_VERSION_PATCH").unwrap_or_default().parse().unwrap_or(0);
    let version =
        env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| format!("{major}.{minor}.{patch}"));

    // what the service exes are, apart from the package version they also carry. setsu offers a
    // --repair (uac, the devices drop) only when the bundled one is higher than the installed one
    // (main/mix/setsu.js), so bump it with any change to the service or the device helper, and only then
    const SERVICE_REVISION: u32 = 2;

    // cargo name, description, shipped name. scripts/vendor-mix.mjs does the renaming
    let bins = [
        ("openwave", "Setsu Mix Audio Mixer", "Setsu Audio", true),
        ("openwave-vdev", "Setsu Mix Virtual Audio Device Helper", "Setsu Mix Devices", false),
        ("openwave-vdev-svc", "Setsu Mix Virtual Audio Service", "Setsu Mix Service", false),
        ("openwave-vst-worker", "Setsu Mix VST Audio Worker", "Setsu Mix VST", false),
    ];

    for (bin_name, description, shipped, include_icon) in bins {
        let rc_path = out_dir.join(format!("{bin_name}.rc"));
        let res_path = out_dir.join(format!("{bin_name}.res"));
        let icon_line = if include_icon { "1 ICON \"assets\\\\openwave.ico\"\r\n\r\n" } else { "" };
        let revision_line = if bin_name.starts_with("openwave-vdev") {
            format!("            VALUE \"ServiceRevision\", \"{SERVICE_REVISION}\\0\"\r\n")
        } else {
            String::new()
        };
        let rc_source = format!(
            "{icon_line}1 VERSIONINFO\r\n\
FILEVERSION {major},{minor},{patch},0\r\n\
PRODUCTVERSION {major},{minor},{patch},0\r\n\
FILEFLAGSMASK 0x3fL\r\n\
FILEFLAGS 0x0L\r\n\
FILEOS 0x40004L\r\n\
FILETYPE 0x1L\r\n\
FILESUBTYPE 0x0L\r\n\
BEGIN\r\n\
    BLOCK \"StringFileInfo\"\r\n\
    BEGIN\r\n\
        BLOCK \"040904b0\"\r\n\
        BEGIN\r\n\
            VALUE \"CompanyName\", \"Setsu Mix\\0\"\r\n\
            VALUE \"FileDescription\", \"{description}\\0\"\r\n\
            VALUE \"FileVersion\", \"{version}.0\\0\"\r\n\
            VALUE \"InternalName\", \"{shipped}\\0\"\r\n\
            VALUE \"LegalCopyright\", \"Copyright (c) 2026 OpenWave contributors\\0\"\r\n\
            VALUE \"OriginalFilename\", \"{shipped}.exe\\0\"\r\n\
            VALUE \"ProductName\", \"Setsu Mix\\0\"\r\n\
            VALUE \"ProductVersion\", \"{version}\\0\"\r\n\
{revision_line}\
        END\r\n\
    END\r\n\
    BLOCK \"VarFileInfo\"\r\n\
    BEGIN\r\n\
        VALUE \"Translation\", 0x0409, 1200\r\n\
    END\r\n\
END\r\n"
        );
        fs::write(&rc_path, rc_source)
            .unwrap_or_else(|e| panic!("failed to write {}: {e}", rc_path.display()));

        let status = Command::new(&rc)
            .current_dir(&manifest_dir)
            .arg("/fo")
            .arg(&res_path)
            .arg(&rc_path)
            .status()
            .unwrap_or_else(|error| panic!("failed to run {}: {error}", rc.display()));
        assert!(status.success(), "{} failed for {bin_name} with status {status}", rc.display());

        println!("cargo::rustc-link-arg-bin={bin_name}={}", res_path.display());
    }
}

fn find_resource_compiler() -> Option<PathBuf> {
    if let Some(path) = find_in_path("rc.exe") {
        return Some(path);
    }
    if let Some(path) = find_windows_kit_rc() {
        return Some(path);
    }
    find_in_path("llvm-rc.exe")
}

fn find_in_path(name: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn find_windows_kit_rc() -> Option<PathBuf> {
    let arch = match env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "x86",
        _ => "x64",
    };

    let program_files_x86 = env::var_os("ProgramFiles(x86)")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files (x86)"));
    let kits_bin = program_files_x86.join(r"Windows Kits\10\bin");
    let entries = fs::read_dir(&kits_bin).ok()?;

    let mut versions: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|path| path.is_dir())
        .collect();
    versions.sort();
    versions.reverse();

    for version_dir in versions {
        let candidate = version_dir.join(arch).join("rc.exe");
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    let fallback = Path::new(&kits_bin).join(arch).join("rc.exe");
    fallback.is_file().then_some(fallback)
}
