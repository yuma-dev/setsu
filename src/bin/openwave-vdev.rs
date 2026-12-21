#![windows_subsystem = "windows"]

fn main() -> std::process::ExitCode {
    use openwave::vdev::ipc::{Attach, run_helper};

    let Ok(args) =
        std::env::args_os().skip(1).map(|arg| arg.into_string()).collect::<Result<Vec<_>, _>>()
    else {
        return std::process::ExitCode::FAILURE;
    };
    match Attach::parse(args).and_then(run_helper) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(_) => std::process::ExitCode::FAILURE,
    }
}
