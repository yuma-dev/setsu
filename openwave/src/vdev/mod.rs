mod backend;
pub mod host;
pub mod ipc;
mod naming;
pub mod service;
mod shm;
mod uac2;
mod usbip;

pub use backend::{VirtualBackend, VirtualDeviceSpec, VirtualDirection, valid_virtual_id};
pub use usbip::Pcm;

use std::path::PathBuf;
use std::sync::Arc;

use backend::validate_name;
use usbip::{Export, Server};

pub const USB_VID_PID: &str = "vid_1209&pid_0001";
const MAX_EXPORTS: usize = 30;

pub struct UsbipVirtualBackend {
    mode: Mode,
    rename_endpoint: fn(&VirtualDeviceSpec, &str) -> Result<(), String>,
}

enum Mode {
    // the service keeps the devices, an engine restart leaves them up
    Hosted(host::Client),
    // devices live and die with this process. dev builds and services from before hosting
    Local { server: Server, driver: PathBuf },
}

impl UsbipVirtualBackend {
    pub fn start(
        rename_endpoint: fn(&VirtualDeviceSpec, &str) -> Result<(), String>,
    ) -> Result<Self, String> {
        if service::use_service().unwrap_or(false) {
            let client = host::Client::new(Box::new(service::host_request));
            match client.hello() {
                Ok(_) => return Ok(Self { mode: Mode::Hosted(client), rename_endpoint }),
                Err(error) => eprintln!("devices stay in the engine: {error}"),
            }
        }
        let driver = ipc::driver_path()?;
        let server = Server::start()
            .map_err(|error| format!("Could not start the USB/IP server: {error}"))?;
        Ok(Self { mode: Mode::Local { server, driver }, rename_endpoint })
    }

    /// devices outlive the engine, so a start finds them already there
    pub fn hosted(&self) -> bool {
        matches!(self.mode, Mode::Hosted(_))
    }
}

impl Drop for UsbipVirtualBackend {
    fn drop(&mut self) {
        // a crash never gets here, only a real quit, and that takes the devices along
        if let Mode::Hosted(client) = &mut self.mode {
            let _ = client.release();
        }
    }
}

impl VirtualBackend for UsbipVirtualBackend {
    type Handle = Arc<Pcm>;

    fn list_devices(&self) -> Vec<VirtualDeviceSpec> {
        let server = match &self.mode {
            Mode::Hosted(client) => return client.list().unwrap_or_default(),
            Mode::Local { server, .. } => server,
        };
        server
            .exports
            .lock()
            .map(|devices| {
                devices
                    .iter()
                    .filter_map(|device| device.spec.lock().ok().map(|spec| spec.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// hosted, this also maps the ring of a device the service already has
    fn create_device(&mut self, spec: VirtualDeviceSpec) -> Result<Self::Handle, String> {
        spec.validate()?;
        let (server, driver) = match &mut self.mode {
            Mode::Hosted(client) => return client.ensure(spec),
            Mode::Local { server, driver } => (&*server, driver.clone()),
        };
        if server.exports.lock().is_ok_and(|devices| {
            devices.iter().any(|device| device.spec.lock().is_ok_and(|s| s.id == spec.id))
        }) {
            return Err("This virtual device is already attached".into());
        }
        let id = spec.id.clone();
        let export = {
            let mut devices = server.exports.lock().map_err(|_| "Virtual devices unavailable")?;
            let bus = (1..=MAX_EXPORTS as u16)
                .find(|bus| devices.iter().all(|device| device.bus != *bus))
                .ok_or("The USB/IP controller has no available ports")?;
            let export = Arc::new(Export::new(bus, spec));
            devices.push(export.clone());
            export
        };
        let request = ipc::Attach::new(server.port, export.bus)?;
        if let Err(error) = ipc::attach(request, &driver) {
            self.remove_device(&id)?;
            return Err(error);
        }
        Ok(export.pcm.clone())
    }

    fn rename_device(&mut self, id: &str, name: &str) -> Result<(), String> {
        let name = name.trim();
        validate_name(name)?;
        let server = match &self.mode {
            Mode::Hosted(client) => {
                let spec = client
                    .list()?
                    .into_iter()
                    .find(|spec| spec.id == id)
                    .ok_or("Virtual device is missing")?;
                (self.rename_endpoint)(&spec, name)?;
                return client.rename(id, name);
            }
            Mode::Local { server, .. } => server,
        };
        let devices = server.exports.lock().map_err(|_| "Virtual devices unavailable")?;
        for device in &*devices {
            let mut spec = device.spec.lock().map_err(|_| "Virtual device unavailable")?;
            if spec.id == id {
                (self.rename_endpoint)(&spec, name)?;
                spec.name = name.to_owned();
                return Ok(());
            }
        }
        Err("Virtual device is missing".into())
    }

    fn remove_device(&mut self, id: &str) -> Result<(), String> {
        let server = match &mut self.mode {
            Mode::Hosted(client) => return client.remove(id),
            Mode::Local { server, .. } => server,
        };
        let mut devices = server.exports.lock().map_err(|_| "Virtual devices unavailable")?;
        let index = devices
            .iter()
            .position(|device| device.spec.lock().is_ok_and(|spec| spec.id == id))
            .ok_or("Virtual device is missing")?;
        devices.remove(index).disconnect();
        Ok(())
    }
}
