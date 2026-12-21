#![windows_subsystem = "windows"]

fn main() -> std::process::ExitCode {
    if openwave::vdev::service::run().is_ok() {
        std::process::ExitCode::SUCCESS
    } else {
        std::process::ExitCode::FAILURE
    }
}
