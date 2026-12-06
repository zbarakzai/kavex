//! HERDR: Persistent streaming BGRA GPU surface registry for native off-screen
//! browser engines (Linux CEF) rendered directly inside GPUI's WGPU pass.

use collections::FxHashMap;
use parking_lot::Mutex;
use std::sync::OnceLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DirtyRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

struct SurfaceSlot {
    width: u32,
    height: u32,
    generation: u64,
    pixels: Vec<u8>,
    dirty: Vec<DirtyRect>,
    full_dirty: bool,
}

struct Registry {
    slots: FxHashMap<u64, SurfaceSlot>,
    removed: Vec<u64>,
}

static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();

fn registry() -> &'static Mutex<Registry> {
    REGISTRY.get_or_init(|| {
        Mutex::new(Registry {
            slots: FxHashMap::default(),
            removed: Vec::new(),
        })
    })
}

/// Update a surface's persistent BGRA framebuffer. Copies only the provided
/// dirty rectangles when dimensions match (zero per-frame heap allocation).
pub fn update_surface_bgra(
    id: u64,
    width: u32,
    height: u32,
    src_bgra: &[u8],
    dirty: &[DirtyRect],
) {
    let byte_len = (width as usize).saturating_mul(height as usize).saturating_mul(4);
    if width == 0 || height == 0 || src_bgra.len() < byte_len {
        return;
    }
    let mut reg = registry().lock();
    let slot = reg.slots.entry(id).or_insert_with(|| SurfaceSlot {
        width: 0,
        height: 0,
        generation: 0,
        pixels: Vec::new(),
        dirty: Vec::new(),
        full_dirty: true,
    });
    if slot.width != width || slot.height != height || slot.pixels.len() != byte_len {
        slot.width = width;
        slot.height = height;
        slot.pixels.resize(byte_len, 0);
        slot.pixels.copy_from_slice(&src_bgra[..byte_len]);
        slot.dirty.clear();
        slot.full_dirty = true;
    } else if dirty.is_empty()
        || dirty
            .iter()
            .any(|r| r.x == 0 && r.y == 0 && r.width >= width && r.height >= height)
    {
        slot.pixels.copy_from_slice(&src_bgra[..byte_len]);
        slot.dirty.clear();
        slot.full_dirty = true;
    } else {
        let stride = (width as usize) * 4;
        for rect in dirty {
            let x0 = rect.x.min(width);
            let y0 = rect.y.min(height);
            let x1 = rect.x.saturating_add(rect.width).min(width);
            let y1 = rect.y.saturating_add(rect.height).min(height);
            if x1 <= x0 || y1 <= y0 {
                continue;
            }
            let row_bytes = ((x1 - x0) as usize) * 4;
            for y in y0..y1 {
                let off = (y as usize) * stride + (x0 as usize) * 4;
                slot.pixels[off..off + row_bytes].copy_from_slice(&src_bgra[off..off + row_bytes]);
            }
            if !slot.full_dirty {
                slot.dirty.push(DirtyRect {
                    x: x0,
                    y: y0,
                    width: x1 - x0,
                    height: y1 - y0,
                });
                if slot.dirty.len() > 32 {
                    slot.dirty.clear();
                    slot.full_dirty = true;
                }
            }
        }
    }
    slot.generation = slot.generation.wrapping_add(1).max(1);
}

/// Returns true if a surface has at least one uploaded frame ready to paint.
pub fn has_surface(id: u64) -> bool {
    registry()
        .lock()
        .slots
        .get(&id)
        .is_some_and(|s| s.width > 0 && s.height > 0 && s.generation > 0)
}

/// Remove a closed surface and mark its GPU texture for cleanup.
pub fn remove_surface(id: u64) {
    let mut reg = registry().lock();
    reg.slots.remove(&id);
    reg.removed.push(id);
}

/// Clone the latest live BGRA pixels for zero-flash evidence cropping.
pub fn snapshot_surface_bgra(id: u64) -> Option<(u32, u32, Vec<u8>)> {
    let reg = registry().lock();
    let slot = reg.slots.get(&id)?;
    if slot.width == 0 || slot.height == 0 || slot.pixels.is_empty() {
        return None;
    }
    Some((slot.width, slot.height, slot.pixels.clone()))
}

pub(crate) fn take_removed_ids() -> Vec<u64> {
    let mut reg = registry().lock();
    std::mem::take(&mut reg.removed)
}

/// Access a surface slot under the registry lock to upload dirty rects directly
/// to WGPU without copying the framebuffer a second time.
pub(crate) fn with_surface_for_upload<R>(
    id: u64,
    uploaded_generation: u64,
    f: impl FnOnce(u32, u32, u64, bool, &[DirtyRect], &[u8]) -> R,
) -> Option<R> {
    let mut reg = registry().lock();
    let slot = reg.slots.get_mut(&id)?;
    if slot.width == 0 || slot.height == 0 || slot.generation == 0 {
        return None;
    }
    if slot.generation == uploaded_generation {
        return None;
    }
    let full = slot.full_dirty || uploaded_generation == 0;
    let out = f(
        slot.width,
        slot.height,
        slot.generation,
        full,
        &slot.dirty,
        &slot.pixels,
    );
    slot.dirty.clear();
    slot.full_dirty = false;
    Some(out)
}
