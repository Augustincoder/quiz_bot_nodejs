pub mod differ;
pub mod indexer;
pub mod models;
pub mod normalizer;
pub mod renderer;

use indexer::IndexedTimetableResult;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::sync::atomic::{AtomicUsize, Ordering};

const RENDER_TRIM_INTERVAL: usize = 10;
const RENDER_LARGE_PNG_BYTES: usize = 1024 * 1024;
static RENDER_TRIM_COUNTER: AtomicUsize = AtomicUsize::new(0);

/// Pressure-aware periodic native heap trim policy (RST-06).
fn should_trim_after_render(render_seq: usize, png_byte_len: usize) -> bool {
    png_byte_len > RENDER_LARGE_PNG_BYTES || (render_seq > 0 && render_seq % RENDER_TRIM_INTERVAL == 0)
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn configure_glibc_allocator() {
    static INIT: std::sync::Once = std::sync::Once::new();
    INIT.call_once(|| {
        // SAFETY: mallopt tunes glibc arena count and mmap threshold for 512MB container RSS stability.
        unsafe {
            libc::mallopt(libc::M_ARENA_MAX, 2);
            libc::mallopt(libc::M_MMAP_THRESHOLD, 131072);
        }
    });
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn trim_glibc_heap() -> bool {
    configure_glibc_allocator();
    // SAFETY: glibc malloc_trim(0) returns freed arena pages above threshold to the OS kernel.
    unsafe { libc::malloc_trim(0) != 0 }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn trim_glibc_heap() -> bool {
    false
}

/// Releases freed glibc arena pages back to the Linux OS; returns false on other platforms.
#[napi]
pub fn trim_native_memory() -> bool {
    trim_glibc_heap()
}

#[napi]
pub fn health_check() -> String {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    configure_glibc_allocator();
    "ok".to_string()
}

pub struct IndexFileTask {
    file_path: String,
    default_num: String,
}

#[napi]
impl Task for IndexFileTask {
    type Output = IndexedTimetableResult;
    type JsValue = IndexedTimetableResult;

    fn compute(&mut self) -> Result<Self::Output> {
        #[cfg(all(target_os = "linux", target_env = "gnu"))]
        configure_glibc_allocator();
        let bytes = std::fs::read(&self.file_path)
            .map_err(|e| Error::from_reason(format!("Failed to read timetable file '{}': {e}", self.file_path)))?;
        let res = indexer::index_timetable_from_bytes(&bytes, &self.default_num).map_err(Error::from_reason);
        drop(bytes);
        trim_glibc_heap();
        res
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn index_timetable_from_file(
    file_path: String,
    default_num: Option<String>,
) -> AsyncTask<IndexFileTask> {
    AsyncTask::new(IndexFileTask {
        file_path,
        default_num: default_num.unwrap_or_else(|| "94".to_string()),
    })
}

pub struct IndexBufferTask {
    bytes: Vec<u8>,
    default_num: String,
}

#[napi]
impl Task for IndexBufferTask {
    type Output = IndexedTimetableResult;
    type JsValue = IndexedTimetableResult;

    fn compute(&mut self) -> Result<Self::Output> {
        #[cfg(all(target_os = "linux", target_env = "gnu"))]
        configure_glibc_allocator();
        let bytes = std::mem::take(&mut self.bytes);
        let res = indexer::index_timetable_from_bytes(&bytes, &self.default_num)
            .map_err(Error::from_reason);
        drop(bytes);
        trim_glibc_heap();
        res
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn index_timetable_from_buffer(
    buffer: Buffer,
    default_num: Option<String>,
) -> AsyncTask<IndexBufferTask> {
    AsyncTask::new(IndexBufferTask {
        bytes: buffer.as_ref().to_vec(),
        default_num: default_num.unwrap_or_else(|| "94".to_string()),
    })
}

pub struct ComputeHashTask {
    schedule_json: String,
}

#[napi]
impl Task for ComputeHashTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        indexer::compute_schedule_hash_from_json(&self.schedule_json).map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn compute_schedule_hash(schedule_json: String) -> AsyncTask<ComputeHashTask> {
    AsyncTask::new(ComputeHashTask { schedule_json })
}

pub struct ComputeHashesBatchTask {
    items_json: String,
}

#[napi]
impl Task for ComputeHashesBatchTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        indexer::compute_hashes_batch_json(&self.items_json).map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn compute_schedule_hashes_batch(items_json: String) -> AsyncTask<ComputeHashesBatchTask> {
    AsyncTask::new(ComputeHashesBatchTask { items_json })
}

pub struct DiffSchedulesTask {
    old_json: String,
    new_json: String,
}

#[napi]
impl Task for DiffSchedulesTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        differ::diff_schedules_json(&self.old_json, &self.new_json).map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn diff_schedules(old_json: String, new_json: String) -> AsyncTask<DiffSchedulesTask> {
    AsyncTask::new(DiffSchedulesTask { old_json, new_json })
}

pub struct RenderSchedulePngTask {
    class_name: String,
    schedule_json: String,
    theme_name: String,
}

#[napi]
impl Task for RenderSchedulePngTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        #[cfg(all(target_os = "linux", target_env = "gnu"))]
        configure_glibc_allocator();
        let schedule_json = std::mem::take(&mut self.schedule_json);
        let res = renderer::render_schedule_to_png(&self.class_name, &schedule_json, &self.theme_name)
            .map_err(Error::from_reason);
        drop(schedule_json);
        let render_seq = RENDER_TRIM_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
        let png_len = res.as_ref().map(|v| v.len()).unwrap_or(0);
        if should_trim_after_render(render_seq, png_len) {
            trim_glibc_heap();
        }
        res
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}

#[napi]
pub fn render_schedule_png(
    class_name: String,
    schedule_json: String,
    theme_name: Option<String>,
) -> AsyncTask<RenderSchedulePngTask> {
    AsyncTask::new(RenderSchedulePngTask {
        class_name,
        schedule_json,
        theme_name: theme_name.unwrap_or_else(|| "dark".to_string()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_trim_native_memory_safe() {
        let trimmed = trim_native_memory();
        #[cfg(not(all(target_os = "linux", target_env = "gnu")))]
        assert!(!trimmed);
        #[cfg(all(target_os = "linux", target_env = "gnu"))]
        let _ = trimmed;
    }

    #[test]
    fn test_periodic_render_trim_policy() {
        assert!(!should_trim_after_render(1, 500_000));
        assert!(!should_trim_after_render(9, 500_000));
        assert!(should_trim_after_render(10, 500_000), "Trim every 10th render");
        assert!(should_trim_after_render(2, 1_500_000), "Trim immediately on large PNG > 1 MiB");
    }
}
