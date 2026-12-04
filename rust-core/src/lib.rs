pub mod differ;
pub mod indexer;
pub mod models;
pub mod normalizer;
pub mod renderer;

use indexer::IndexedTimetableResult;
use napi::bindgen_prelude::*;
use napi_derive::napi;

#[napi]
pub fn health_check() -> String {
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
        let bytes = std::fs::read(&self.file_path)
            .map_err(|e| Error::from_reason(format!("Failed to read timetable file '{}': {e}", self.file_path)))?;
        indexer::index_timetable_from_bytes(&bytes, &self.default_num).map_err(Error::from_reason)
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
        indexer::index_timetable_from_bytes(&self.bytes, &self.default_num)
            .map_err(Error::from_reason)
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
        renderer::render_schedule_to_png(&self.class_name, &self.schedule_json, &self.theme_name)
            .map_err(Error::from_reason)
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
