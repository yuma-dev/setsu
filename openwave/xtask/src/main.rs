mod tui;

use std::env;
use std::fs;
use std::io::IsTerminal;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};

pub type SemVer = (u64, u64, u64);

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    let mut args = env::args().skip(1);
    match args.next().as_deref() {
        Some("release") => run_release(args.collect()),
        Some("-h" | "--help" | "help") | None => {
            print_help();
            Ok(())
        }
        Some(other) => Err(format!("unknown subcommand '{other}'. Run `cargo x help`.")),
    }
}

fn print_help() {
    println!(
        "OpenWave release assistant (cargo x)

USAGE:
    cargo x release [VERSION] [OPTIONS]

    By default, launches an interactive TUI to pick the version, craft and
    preview Markdown release notes (auto-populated from git log), and run
    the full release pipeline.

VERSION (for --non-interactive):
    current            Release the current Cargo.toml version
    patch              Bump patch version (0.1.0 -> 0.1.1)
    minor              Bump minor version (0.1.0 -> 0.2.0)
    major              Bump major version (0.1.0 -> 1.0.0)
    X.Y.Z              Explicit three-part SemVer version (required by MSI)

OPTIONS:
    --non-interactive  Run without the TUI (for scripts/CI)
    --dry-run          Preview actions without modifying files, tagging, or pushing
    --no-push          Commit and tag locally without pushing to the git remote
    --skip-checks      Skip fmt, clippy, test, and Stream Deck plugin checks
    --remote <NAME>    Git remote to push to (default: origin)
    -h, --help         Show this help"
    );
}

struct ReleaseOpts {
    version_arg: Option<String>,
    non_interactive: bool,
    dry_run: bool,
    no_push: bool,
    skip_checks: bool,
    remote: String,
}

fn parse_release_opts(args: Vec<String>) -> Result<ReleaseOpts, String> {
    let mut opts = ReleaseOpts {
        version_arg: None,
        non_interactive: false,
        dry_run: false,
        no_push: false,
        skip_checks: false,
        remote: "origin".to_owned(),
    };
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "-h" | "--help" => {
                print_help();
                std::process::exit(0);
            }
            "--non-interactive" => opts.non_interactive = true,
            "--dry-run" => opts.dry_run = true,
            "--no-push" => opts.no_push = true,
            "--skip-checks" => opts.skip_checks = true,
            "--remote" => {
                opts.remote =
                    iter.next().ok_or_else(|| "--remote requires a remote name".to_owned())?;
            }
            s if s.starts_with('-') => return Err(format!("unknown option '{s}'")),
            pos => {
                if opts.version_arg.is_some() {
                    return Err(format!("unexpected extra argument '{pos}'"));
                }
                opts.version_arg = Some(pos.to_owned());
            }
        }
    }
    Ok(opts)
}

fn repo_root() -> Result<PathBuf, String> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest_dir
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "could not locate repository root".to_owned())
}

fn collect_repo_context(
    root: &Path,
    current_version: SemVer,
    remote: &str,
) -> Result<tui::RepoContext, String> {
    let branch = git_output(root, &["rev-parse", "--abbrev-ref", "HEAD"])?.trim().to_owned();
    let status = git_output(root, &["status", "--porcelain", "--untracked-files=no"])?;
    let is_clean = status.trim().is_empty();
    let last_tag = Command::new("git")
        .args(["describe", "--tags", "--abbrev=0"])
        .current_dir(root)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .filter(|s| !s.is_empty());
    let has_origin = git_success(root, &["remote", "get-url", remote]);

    let log_range = match &last_tag {
        Some(tag) => format!("{tag}..HEAD"),
        None => "HEAD".to_owned(),
    };
    let commits_raw = git_output(root, &["log", &log_range, "-n", "12", "--pretty=format:%s"])
        .unwrap_or_default();
    let commits =
        commits_raw.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_owned).collect();

    Ok(tui::RepoContext {
        current_version,
        branch,
        is_clean,
        last_tag,
        has_origin,
        commits,
    })
}

struct ReleasePlan {
    current: SemVer,
    target: SemVer,
    notes_markdown: Option<String>,
    run_checks: bool,
    push_remote: bool,
    remote: String,
    dry_run: bool,
}

fn run_release(args: Vec<String>) -> Result<(), String> {
    let opts = parse_release_opts(args)?;
    let root = repo_root()?;
    let cargo_toml_path = root.join("Cargo.toml");
    let cargo_toml = fs::read_to_string(&cargo_toml_path)
        .map_err(|e| format!("failed to read Cargo.toml: {e}"))?;
    let current = parse_package_version(&cargo_toml)?;

    let use_tui =
        !opts.non_interactive && opts.version_arg.is_none() && std::io::stdout().is_terminal();

    let plan = if use_tui {
        let ctx = collect_repo_context(&root, current, &opts.remote)?;
        let Some(res) = tui::run_tui(&root, ctx, opts.dry_run, opts.no_push, opts.remote)? else {
            println!("Release cancelled.");
            return Ok(());
        };
        ReleasePlan {
            current,
            target: res.target_version,
            notes_markdown: Some(res.notes_markdown),
            run_checks: res.run_checks,
            push_remote: res.push_remote,
            remote: res.remote,
            dry_run: res.dry_run,
        }
    } else {
        let target = match opts.version_arg.as_deref() {
            None | Some("current") => current,
            Some("patch") => (current.0, current.1, current.2 + 1),
            Some("minor") => (current.0, current.1 + 1, 0),
            Some("major") => (current.0 + 1, 0, 0),
            Some(explicit) => parse_semver(explicit)?,
        };
        ReleasePlan {
            current,
            target,
            notes_markdown: None,
            run_checks: !opts.skip_checks,
            push_remote: !opts.no_push,
            remote: opts.remote,
            dry_run: opts.dry_run,
        }
    };

    execute_release(&root, &cargo_toml_path, &cargo_toml, plan)
}

fn execute_release(
    root: &Path,
    cargo_toml_path: &Path,
    cargo_toml: &str,
    plan: ReleasePlan,
) -> Result<(), String> {
    let current_str = format!("{}.{}.{}", plan.current.0, plan.current.1, plan.current.2);
    let target_str = format!("{}.{}.{}", plan.target.0, plan.target.1, plan.target.2);
    let tag = format!("v{target_str}");

    println!("OpenWave release: {current_str} -> {target_str} (tag {tag})");

    let status = git_output(root, &["status", "--porcelain", "--untracked-files=no"])?;
    if !status.trim().is_empty() {
        return Err(
            "working tree has uncommitted changes to tracked files; commit or stash them first"
                .to_owned(),
        );
    }

    if git_success(root, &["rev-parse", "-q", "--verify", &format!("refs/tags/{tag}")]) {
        return Err(format!(
            "tag '{tag}' already exists locally. Pick a newer version (patch/minor/major/X.Y.Z)."
        ));
    }

    let branch = git_output(root, &["rev-parse", "--abbrev-ref", "HEAD"])?.trim().to_owned();
    if branch == "HEAD" {
        return Err(
            "cannot release from a detached HEAD; checkout your release branch first".into()
        );
    }

    if plan.push_remote {
        if !git_success(root, &["remote", "get-url", &plan.remote]) {
            return Err(format!(
                "git remote '{}' is not configured. Add it (e.g. `git remote add origin https://github.com/heyngra/openwave.git`) or disable pushing.",
                plan.remote
            ));
        }
        let remote_tag =
            git_output(root, &["ls-remote", "--tags", &plan.remote, &format!("refs/tags/{tag}")])?;
        if !remote_tag.trim().is_empty() {
            return Err(format!("tag '{tag}' already exists on remote '{}'", plan.remote));
        }
        println!("Checking push permissions on remote '{}'...", plan.remote);
        run_cmd(
            root,
            "git",
            &["push", "--dry-run", &plan.remote, &format!("HEAD:refs/heads/{branch}")],
        )?;
    }

    if plan.dry_run {
        println!("[dry-run] Would bump Cargo.toml/Cargo.lock: {}", plan.current != plan.target);
        if plan.run_checks {
            println!(
                "[dry-run] Would run cargo fmt --check, cargo clippy, cargo test, and streamdeck-plugin/pack.ps1"
            );
        }
        println!(
            "[dry-run] Would create annotated tag {tag} on branch {branch} (custom markdown notes: {})",
            plan.notes_markdown.is_some()
        );
        if plan.push_remote {
            println!(
                "[dry-run] Would push {branch} and {tag} to '{}' (triggering GitHub Release workflow)",
                plan.remote
            );
        }
        return Ok(());
    }

    if plan.current != plan.target {
        println!("Bumping Cargo.toml version to {target_str}...");
        let updated = replace_package_version(cargo_toml, &target_str)?;
        fs::write(cargo_toml_path, updated)
            .map_err(|e| format!("failed to write Cargo.toml: {e}"))?;
        run_cmd(root, "cargo", &["check", "--quiet"])?;
    }

    if plan.run_checks {
        println!("Running cargo fmt --check...");
        run_cmd(root, "cargo", &["fmt", "--check"])?;
        println!("Running cargo clippy...");
        run_cmd(root, "cargo", &["clippy", "--locked", "--all-targets", "--", "-D", "warnings"])?;
        println!("Running cargo test...");
        run_cmd(root, "cargo", &["test", "--locked"])?;
        println!("Validating and packing Stream Deck plugin...");
        run_cmd(root, "pwsh", &["-File", "streamdeck-plugin/pack.ps1"])?;
    }

    let post_status = git_output(root, &["status", "--porcelain", "--untracked-files=no"])?;
    if !post_status.trim().is_empty() {
        run_cmd(root, "git", &["add", "-u"])?;
        run_cmd(root, "git", &["commit", "-m", &format!("Release {tag}")])?;
    }

    println!("Creating annotated tag {tag}...");
    if let Some(notes) = &plan.notes_markdown {
        let notes_file = env::temp_dir().join(format!("openwave-tag-notes-{tag}.md"));
        fs::write(&notes_file, notes)
            .map_err(|e| format!("failed to write temporary release notes file: {e}"))?;
        let tag_res =
            run_cmd(root, "git", &["tag", "-a", &tag, "-F", &notes_file.to_string_lossy()]);
        let _ = fs::remove_file(&notes_file);
        tag_res?;
    } else {
        run_cmd(root, "git", &["tag", "-a", &tag, "-m", &format!("Release {tag}")])?;
    }

    if !plan.push_remote {
        println!("Done (local tag only). Push when ready:");
        println!("  git push {} {branch} {tag}", plan.remote);
    } else {
        println!("Pushing {branch} and {tag} to '{}'...", plan.remote);
        run_cmd(root, "git", &["push", &plan.remote, &branch, &tag])?;
        println!(
            "Release {tag} pushed! GitHub Actions will build and publish the release artifacts."
        );
    }

    Ok(())
}

pub fn parse_semver(s: &str) -> Result<SemVer, String> {
    let clean = s.trim().trim_start_matches(['v', 'V']);
    let mut parts = clean.split('.');
    let major = parts
        .next()
        .and_then(|p| p.parse::<u64>().ok())
        .ok_or_else(|| format!("invalid version '{s}'; expected X.Y.Z"))?;
    let minor = parts
        .next()
        .and_then(|p| p.parse::<u64>().ok())
        .ok_or_else(|| format!("invalid version '{s}'; expected X.Y.Z"))?;
    let patch = parts
        .next()
        .and_then(|p| p.parse::<u64>().ok())
        .ok_or_else(|| format!("invalid version '{s}'; expected X.Y.Z"))?;
    if parts.next().is_some() {
        return Err(format!("invalid version '{s}'; expected three-part X.Y.Z for MSI"));
    }
    Ok((major, minor, patch))
}

fn parse_package_version(cargo_toml: &str) -> Result<SemVer, String> {
    let mut in_package = false;
    for line in cargo_toml.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            in_package = trimmed == "[package]";
            continue;
        }
        if in_package && let Some(rest) = trimmed.strip_prefix("version") {
            let rest = rest.trim_start();
            if let Some(rest) = rest.strip_prefix('=') {
                let val = rest.trim().trim_matches('"');
                return parse_semver(val);
            }
        }
    }
    Err("could not find [package] version in Cargo.toml".to_owned())
}

fn replace_package_version(cargo_toml: &str, new_version: &str) -> Result<String, String> {
    let mut in_package = false;
    let mut replaced = false;
    let mut out = String::with_capacity(cargo_toml.len() + 16);
    for line in cargo_toml.split_inclusive('\n') {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            in_package = trimmed == "[package]";
        } else if in_package && !replaced && trimmed.starts_with("version") {
            let after = trimmed.strip_prefix("version").unwrap().trim_start();
            if after.starts_with('=') {
                let ending = if line.ends_with("\r\n") {
                    "\r\n"
                } else if line.ends_with('\n') {
                    "\n"
                } else {
                    ""
                };
                out.push_str(&format!("version = \"{new_version}\"{ending}"));
                replaced = true;
                continue;
            }
        }
        out.push_str(line);
    }
    if !replaced {
        return Err("could not update [package] version in Cargo.toml".to_owned());
    }
    Ok(out)
}

fn run_cmd(cwd: &Path, program: &str, args: &[&str]) -> Result<(), String> {
    let status = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .status()
        .map_err(|e| format!("failed to run `{program}`: {e}"))?;
    if !status.success() {
        return Err(format!("`{program} {}` failed with {status}", args.join(" ")));
    }
    Ok(())
}

fn git_output(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("failed to run `git`: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("`git {}` failed: {}", args.join(" "), stderr.trim()));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn git_success(cwd: &Path, args: &[&str]) -> bool {
    Command::new("git")
        .args(args)
        .current_dir(cwd)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}
