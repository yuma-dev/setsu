mod backend;
pub mod ipc;
pub mod service;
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
    server: Server,
    driver: PathBuf,
    rename_endpoint: fn(&VirtualDeviceSpec, &str) -> Result<(), String>,
}

impl UsbipVirtualBackend {
    pub fn start(
        rename_endpoint: fn(&VirtualDeviceSpec, &str) -> Result<(), String>,
    ) -> Result<Self, String> {
        let driver = ipc::driver_path()?;
        let server = Server::start()
            .map_err(|error| format!("Could not start the USB/IP server: {error}"))?;
        Ok(Self { server, driver, rename_endpoint })
    }
}

impl VirtualBackend for UsbipVirtualBackend {
    type Handle = Arc<Pcm>;

    fn list_devices(&self) -> Vec<VirtualDeviceSpec> {
        self.server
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

    fn create_device(&mut self, spec: VirtualDeviceSpec) -> Result<Self::Handle, String> {
        spec.validate()?;
        if self.list_devices().iter().any(|device| device.id == spec.id) {
            return Err("This virtual device is already attached".into());
        }
        let id = spec.id.clone();
        let export = {
            let mut devices =
                self.server.exports.lock().map_err(|_| "Virtual devices unavailable")?;
            let bus = (1..=MAX_EXPORTS as u16)
                .find(|bus| devices.iter().all(|device| device.bus != *bus))
                .ok_or("The USB/IP controller has no available ports")?;
            let export = Arc::new(Export::new(bus, spec));
            devices.push(export.clone());
            export
        };
        let request = ipc::Attach::new(self.server.port, export.bus)?;
        if let Err(error) = ipc::attach(request, &self.driver) {
            self.remove_device(&id)?;
            return Err(error);
        }
        Ok(export.pcm.clone())
    }

    fn rename_device(&mut self, id: &str, name: &str) -> Result<(), String> {
        let name = name.trim();
        validate_name(name)?;
        let devices = self.server.exports.lock().map_err(|_| "Virtual devices unavailable")?;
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
        let mut devices = self.server.exports.lock().map_err(|_| "Virtual devices unavailable")?;
        let index = devices
            .iter()
            .position(|device| device.spec.lock().is_ok_and(|spec| spec.id == id))
            .ok_or("Virtual device is missing")?;
        devices.remove(index).disconnect();
        Ok(())
    }
}
