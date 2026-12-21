//! Android tier-one workers do not host native plugin editors.
use std::io;
use vst_audio_protocol::{EditorImage, ParentWindow};

const UNSUPPORTED: &str = "plugin editors are not supported on Android";

#[derive(Debug)]
pub struct EditorWindow;

impl EditorWindow {
    pub fn open(_title: &str, _width: i32, _height: i32) -> io::Result<Self> {
        Err(io::Error::new(io::ErrorKind::Unsupported, UNSUPPORTED))
    }

    pub fn open_embedded(_parent: ParentWindow, _width: i32, _height: i32) -> io::Result<Self> {
        Err(io::Error::new(io::ErrorKind::Unsupported, UNSUPPORTED))
    }

    pub fn scale(&self) -> f32 {
        1.0
    }

    pub fn parent(&self) -> Option<ParentWindow> {
        None
    }

    pub fn handle_value(&self) -> usize {
        0
    }

    pub fn pump(&self) -> bool {
        false
    }

    pub fn show(&self, _visible: bool) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::Unsupported, UNSUPPORTED))
    }

    pub fn focus(&self) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::Unsupported, UNSUPPORTED))
    }

    pub fn status(&self) -> io::Result<(bool, u32, u32)> {
        Err(io::Error::new(io::ErrorKind::Unsupported, UNSUPPORTED))
    }

    pub fn resize(&self, _width: i32, _height: i32) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::Unsupported, UNSUPPORTED))
    }

    pub fn capture(&self) -> io::Result<EditorImage> {
        Err(io::Error::new(io::ErrorKind::Unsupported, UNSUPPORTED))
    }

    pub fn request_close(&self) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::Unsupported, UNSUPPORTED))
    }
}
