use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub struct Latest<T> {
    value: Arc<Mutex<Option<T>>>,
    ready: Receiver<()>,
}

impl<T> Latest<T> {
    pub fn channel() -> (impl Fn(T) -> bool, Self) {
        Self::channel_with(|_, _| {})
    }

    pub fn channel_with(merge: impl Fn(&T, &mut T)) -> (impl Fn(T) -> bool, Self) {
        let (signal, ready) = mpsc::sync_channel(1);
        let value = Arc::new(Mutex::new(None));
        let slot = Arc::downgrade(&value);
        let publish = move |mut next| {
            let Some(slot) = slot.upgrade() else {
                return false;
            };
            let previous = {
                let mut pending = slot.lock().unwrap();
                if let Some(old) = pending.as_ref() {
                    merge(old, &mut next);
                }
                pending.replace(next)
            };
            previous.is_some() || signal.try_send(()).is_ok()
        };
        (publish, Self { value, ready })
    }

    pub fn has_pending(&self) -> bool {
        self.value.lock().unwrap().is_some()
    }

    pub fn take(&self) -> Option<T> {
        self.ready.try_recv().ok()?;
        self.value.lock().unwrap().take()
    }

    pub fn recv(&self) -> Option<T> {
        self.ready.recv().ok()?;
        self.value.lock().unwrap().take()
    }

    pub fn recv_timeout(&self, timeout: Duration) -> Result<T, RecvTimeoutError> {
        self.ready.recv_timeout(timeout)?;
        Ok(self.value.lock().unwrap().take().unwrap())
    }
}
