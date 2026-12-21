#![allow(dead_code)]

#[path = "../../vendor/vst-audio-worker-sys/src/vst2.rs"]
mod vst2;

use std::ffi::c_void;
use std::sync::atomic::{AtomicU8, AtomicU32, AtomicUsize, Ordering::Relaxed};
use vst2::*;

struct Programs {
    current: AtomicUsize,
    gains: [AtomicU32; 2],
    names: [AtomicU8; 2],
}

unsafe fn programs<'a>(effect: *mut AEffect) -> &'a Programs {
    unsafe { &*(*effect).object.cast() }
}

unsafe extern "C" fn dispatch(
    effect: *mut AEffect,
    opcode: i32,
    _: i32,
    value: isize,
    pointer: *mut c_void,
    _: f32,
) -> isize {
    match opcode {
        CLOSE => unsafe {
            drop(Box::from_raw((*effect).object.cast::<Programs>()));
            drop(Box::from_raw(effect));
        },
        SET_PROGRAM => unsafe { programs(effect).current.store(value as usize, Relaxed) },
        GET_PROGRAM => return unsafe { programs(effect).current.load(Relaxed) as isize },
        SET_PROGRAM_NAME => {
            let state = unsafe { programs(effect) };
            state.names[state.current.load(Relaxed)]
                .store(unsafe { *pointer.cast::<u8>() }, Relaxed);
        }
        GET_PROGRAM_NAME => {
            let state = unsafe { programs(effect) };
            let name = state.names[state.current.load(Relaxed)].load(Relaxed);
            unsafe { pointer.cast::<[u8; 2]>().write([name, 0]) };
            return 1;
        }
        GET_EFFECT_NAME => unsafe {
            std::ptr::copy_nonoverlapping(c"Bank fixture".as_ptr(), pointer.cast(), 13);
            return 1;
        },
        _ => {}
    }
    0
}

unsafe extern "C" fn set(effect: *mut AEffect, _: u32, value: f32) {
    let state = unsafe { programs(effect) };
    state.gains[state.current.load(Relaxed)].store(value.to_bits(), Relaxed);
}

unsafe extern "C" fn get(effect: *mut AEffect, _: u32) -> f32 {
    let state = unsafe { programs(effect) };
    f32::from_bits(state.gains[state.current.load(Relaxed)].load(Relaxed))
}

unsafe extern "C" fn process(
    effect: *mut AEffect,
    _: *const *const f32,
    output: *mut *mut f32,
    frames: i32,
) {
    let state = unsafe { programs(effect) };
    let current = state.current.load(Relaxed);
    for (channel, program) in [current, 1 - current].into_iter().enumerate() {
        let value = if state.names[program].load(Relaxed) == b'A' + program as u8 {
            f32::from_bits(state.gains[program].load(Relaxed))
        } else {
            0.0
        };
        unsafe {
            std::slice::from_raw_parts_mut(*output.add(channel), frames as usize).fill(value);
        }
    }
}

#[unsafe(no_mangle)]
extern "C" fn VSTPluginMain(_: Callback) -> *mut AEffect {
    let programs = Programs {
        current: AtomicUsize::new(1),
        gains: [AtomicU32::new(0), AtomicU32::new(0)],
        names: [AtomicU8::new(0), AtomicU8::new(0)],
    };
    Box::into_raw(Box::new(AEffect {
        dispatcher: Some(dispatch),
        set_parameter: Some(set),
        get_parameter: Some(get),
        num_programs: 2,
        num_params: 1,
        num_inputs: 2,
        num_outputs: 2,
        flags: REPLACING,
        object: Box::into_raw(Box::new(programs)).cast(),
        unique_id: i32::from_be_bytes(*b"Tbnk"),
        process_replacing: Some(process),
        ..AEffect::default()
    }))
}
