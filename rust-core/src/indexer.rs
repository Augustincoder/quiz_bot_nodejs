use crate::models::{
    non_empty_str, simplify_raw_schedule, simplify_schedule_value, value_to_i32, value_to_string,
    ScheduleLesson, SimplifiedScheduleMap,
};
use crate::normalizer::{extract_group_base, normalize_group_name, parse_room_location};
use flate2::read::GzDecoder;
use napi_derive::napi;
use rayon::prelude::*;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::Read;
use std::sync::{Arc, OnceLock};

const MAX_DECOMPRESSED_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB cap (RST-13)

static INDEXER_POOL: OnceLock<Result<rayon::ThreadPool, String>> = OnceLock::new();

/// Recoverable Rayon thread pool initializer defaulting to 1 thread for 0.2 vCPU (RST-10, PERF-004).
pub fn try_get_pool() -> Result<&'static rayon::ThreadPool, String> {
    INDEXER_POOL
        .get_or_init(|| {
            let threads = std::env::var("RUST_RAYON_THREADS")
                .ok()
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(1)
                .clamp(1, 4);
            rayon::ThreadPoolBuilder::new()
                .num_threads(threads)
                .thread_name(|i| format!("quiz-rust-{i}"))
                .build()
                .map_err(|e| format!("Failed to create bounded rayon thread pool: {e}"))
        })
        .as_ref()
        .map_err(|e| e.clone())
}

pub fn get_pool() -> &'static rayon::ThreadPool {
    try_get_pool().expect("bounded rayon pool initialized")
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct ClassRecord {
    pub id: String,
    pub name: String,
    pub short: String,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct ScheduleEntry {
    pub class_id: String,
    pub schedule_json: String,
    pub schedule_hash: String,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct BuildingEntry {
    pub class_id: String,
    pub buildings: Vec<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct EmptyRoomEntry {
    pub slot_key: String,
    pub rooms: Vec<String>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct IndexedTimetableResult {
    pub default_num: String,
    pub classes: Vec<ClassRecord>,
    pub class_name_entries: Vec<Vec<String>>,
    pub class_names_list: Vec<String>,
    pub schedules: Vec<ScheduleEntry>,
    pub buildings: Vec<BuildingEntry>,
    pub empty_rooms: Vec<EmptyRoomEntry>,
    pub card_count: u32,
    pub class_count: u32,
    pub lesson_count: u32,
}

#[derive(Debug, Clone)]
struct SubjectInfo {
    name: Arc<str>,
    color: Arc<str>,
    weight: i32,
}

#[derive(Debug, Clone)]
struct GroupInfo {
    name: String,
    entire_class: bool,
}

#[derive(Debug, Clone)]
struct LessonInfo {
    class_ids: Vec<String>,
    subject_id: String,
    teacher_ids: Vec<String>,
    group_ids: Vec<String>,
    group_names: Vec<String>,
    duration_periods: Option<i32>,
    weeks: String,
}

fn is_truthy_entireclass(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0) != 0,
        Some(Value::String(s)) => {
            let t = s.trim();
            !t.is_empty() && t != "0" && !t.eq_ignore_ascii_case("false")
        }
        _ => false,
    }
}

fn extract_str_array(v: Option<&Value>) -> Vec<String> {
    v.and_then(|val| val.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| non_empty_str(Some(item)))
                .collect()
        })
        .unwrap_or_default()
}

/// Natural numeric comparator matching JS `a.localeCompare(b, undefined, { numeric: true })`.
fn natural_cmp(a: &str, b: &str) -> Ordering {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let mut i = 0;
    let mut j = 0;

    while i < ab.len() && j < bb.len() {
        if ab[i].is_ascii_digit() && bb[j].is_ascii_digit() {
            let start_i = i;
            while i < ab.len() && ab[i].is_ascii_digit() {
                i += 1;
            }
            let start_j = j;
            while j < bb.len() && bb[j].is_ascii_digit() {
                j += 1;
            }
            let num_a = std::str::from_utf8(&ab[start_i..i])
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);
            let num_b = std::str::from_utf8(&bb[start_j..j])
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);
            match num_a.cmp(&num_b) {
                Ordering::Equal => {
                    let len_cmp = (i - start_i).cmp(&(j - start_j));
                    if len_cmp != Ordering::Equal {
                        return len_cmp;
                    }
                }
                non_eq => return non_eq,
            }
        } else {
            let ca = (ab[i] as char).to_ascii_lowercase();
            let cb = (bb[j] as char).to_ascii_lowercase();
            match ca.cmp(&cb) {
                Ordering::Equal => {
                    if ab[i] != bb[j] {
                        return ab[i].cmp(&bb[j]);
                    }
                    i += 1;
                    j += 1;
                }
                non_eq => return non_eq,
            }
        }
    }

    ab.len().cmp(&bb.len())
}

/// Parses JS array index key (`0 <= n < 2^32 - 1` without leading zeros unless `"0"`).
fn js_array_index(key: &str) -> Option<u32> {
    if key == "0" {
        return Some(0);
    }
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes[0] == b'0' || !bytes.iter().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let parsed = key.parse::<u64>().ok()?;
    if parsed < u32::MAX as u64 {
        Some(parsed as u32)
    } else {
        None
    }
}

fn escape_room_html(name: &str) -> String {
    let trimmed = name.trim();
    let mut out = String::with_capacity(trimmed.len());
    for ch in trimmed.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn decode_raw_bytes(bytes: &[u8]) -> Result<Value, String> {
    if bytes.len() as u64 > MAX_DECOMPRESSED_BYTES {
        return Err("EduPage payload exceeds 64MB memory budget".to_string());
    }
    if bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b {
        let decoder = GzDecoder::new(bytes);
        let mut bounded = decoder.take(MAX_DECOMPRESSED_BYTES + 1);
        let mut out = Vec::with_capacity(bytes.len().saturating_mul(6).min(16 * 1024 * 1024));
        bounded
            .read_to_end(&mut out)
            .map_err(|e| format!("Failed to gunzip EduPage payload: {e}"))?;
        if out.len() as u64 > MAX_DECOMPRESSED_BYTES {
            return Err("Decompressed EduPage payload exceeds 64MB memory budget".to_string());
        }
        serde_json::from_slice(&out).map_err(|e| format!("Failed to parse gunzipped JSON: {e}"))
    } else {
        serde_json::from_slice(bytes).map_err(|e| format!("Failed to parse EduPage JSON: {e}"))
    }
}

pub fn index_timetable_from_bytes(
    bytes: &[u8],
    default_num_override: &str,
) -> Result<IndexedTimetableResult, String> {
    let raw = decode_raw_bytes(bytes)?;
    let resolved_default_num = non_empty_str(raw.get("_defaultNum"))
        .unwrap_or_else(|| default_num_override.to_string());

    let tables = raw
        .get("r")
        .and_then(|r| r.get("dbiAccessorRes"))
        .and_then(|d| d.get("tables"))
        .and_then(|t| t.as_array())
        .ok_or_else(|| "Missing r.dbiAccessorRes.tables array in EduPage payload".to_string())?;

    let mut tables_by_id: HashMap<&str, &[Value]> = HashMap::with_capacity(tables.len());
    for t in tables {
        if let (Some(id), Some(rows)) = (
            t.get("id").and_then(|v| v.as_str()),
            t.get("data_rows").and_then(|v| v.as_array()),
        ) {
            tables_by_id.insert(id, rows.as_slice());
        }
    }

    let find_rows = |tid: &str| -> &[Value] { tables_by_id.get(tid).copied().unwrap_or(&[]) };

    let raw_classrooms = find_rows("classrooms");
    let raw_periods = find_rows("periods");
    let raw_teachers = find_rows("teachers");
    let raw_classes = find_rows("classes");
    let raw_groups = find_rows("groups");
    let raw_lessons = find_rows("lessons");
    let raw_cards = find_rows("cards");
    let raw_subjects = find_rows("subjects");

    // Sanity validation matching Guardrail / JS thresholds
    if raw_classes.len() < 50 || raw_cards.len() < 100 || raw_lessons.len() < 50 {
        return Err(format!(
            "Incomplete EduPage dataset: classes={}, cards={}, lessons={}",
            raw_classes.len(),
            raw_cards.len(),
            raw_lessons.len()
        ));
    }

    // Classrooms: preserve JS Object.entries key enumeration order (RST-03: shared Arc<str>)
    let mut rooms_map: HashMap<String, (usize, Arc<str>)> = HashMap::with_capacity(raw_classrooms.len());
    for (seq, r) in raw_classrooms.iter().enumerate() {
        let Some(id) = non_empty_str(r.get("id")) else {
            continue;
        };
        let label = non_empty_str(r.get("short"))
            .or_else(|| non_empty_str(r.get("name")))
            .unwrap_or_default();
        rooms_map.insert(id, (seq, Arc::<str>::from(label)));
    }

    let mut rooms_ordered: Vec<(String, String)> = rooms_map
        .iter()
        .map(|(id, (_, label))| (id.clone(), label.to_string()))
        .collect();
    rooms_ordered.sort_by(|(ka, _), (kb, _)| match (js_array_index(ka), js_array_index(kb)) {
        (Some(ia), Some(ib)) => ia.cmp(&ib),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => {
            let sa = rooms_map.get(ka).map(|v| v.0).unwrap_or(0);
            let sb = rooms_map.get(kb).map(|v| v.0).unwrap_or(0);
            sa.cmp(&sb)
        }
    });

    let mut periods_map: HashMap<String, i32> = HashMap::with_capacity(raw_periods.len());
    for p in raw_periods {
        if let (Some(id), Some(p_num)) = (
            non_empty_str(p.get("id")),
            value_to_i32(p.get("period")),
        ) {
            periods_map.insert(id, p_num);
        }
    }

    let mut teachers_map: HashMap<String, Arc<str>> = HashMap::with_capacity(raw_teachers.len());
    for t in raw_teachers {
        if let Some(id) = non_empty_str(t.get("id")) {
            let name = non_empty_str(t.get("name"))
                .or_else(|| non_empty_str(t.get("short")))
                .unwrap_or_else(|| "?".to_string());
            teachers_map.insert(id, Arc::<str>::from(name));
        }
    }

    let mut group_map: HashMap<String, GroupInfo> = HashMap::with_capacity(raw_groups.len());
    for g in raw_groups {
        if let Some(id) = non_empty_str(g.get("id")) {
            group_map.insert(
                id,
                GroupInfo {
                    name: value_to_string(g.get("name")),
                    entire_class: is_truthy_entireclass(g.get("entireclass")),
                },
            );
        }
    }

    let mut lesson_map: HashMap<String, LessonInfo> = HashMap::with_capacity(raw_lessons.len());
    for l in raw_lessons {
        if let Some(id) = non_empty_str(l.get("id")) {
            lesson_map.insert(
                id,
                LessonInfo {
                    class_ids: extract_str_array(l.get("classids")),
                    subject_id: value_to_string(l.get("subjectid")),
                    teacher_ids: extract_str_array(l.get("teacherids")),
                    group_ids: extract_str_array(l.get("groupids")),
                    group_names: extract_str_array(l.get("groupnames")),
                    duration_periods: value_to_i32(l.get("durationperiods")),
                    weeks: value_to_string(l.get("weeks")),
                },
            );
        }
    }

    let mut subjects_map: HashMap<String, SubjectInfo> = HashMap::with_capacity(raw_subjects.len());
    for s in raw_subjects {
        if let Some(id) = non_empty_str(s.get("id")) {
            let name = non_empty_str(s.get("name"))
                .or_else(|| non_empty_str(s.get("short")))
                .unwrap_or_else(|| "Noma'lum fan".to_string());
            let color = non_empty_str(s.get("color")).unwrap_or_else(|| "#CCCCCC".to_string());
            let weight = value_to_i32(s.get("contract_weight"))
                .filter(|&w| w != 0)
                .unwrap_or(1);
            subjects_map.insert(
                id,
                SubjectInfo {
                    name: Arc::<str>::from(name),
                    color: Arc::<str>::from(color),
                    weight,
                },
            );
        }
    }

    let mut classes_vec: Vec<ClassRecord> = Vec::with_capacity(raw_classes.len());
    let mut classes_by_id: HashMap<String, ClassRecord> = HashMap::with_capacity(raw_classes.len());
    let mut classes_by_name: HashMap<String, String> = HashMap::with_capacity(raw_classes.len() * 6);
    let mut name_insert_order: Vec<String> = Vec::with_capacity(raw_classes.len() * 6);

    let mut record_name_alias = |key: String, cid: &str| {
        if !classes_by_name.contains_key(&key) {
            name_insert_order.push(key.clone());
        }
        classes_by_name.insert(key, cid.to_string());
    };

    for c in raw_classes {
        let cid = value_to_string(c.get("id"));
        if cid.is_empty() {
            continue;
        }
        let raw_name = value_to_string(c.get("name"));
        let raw_short = value_to_string(c.get("short"));
        let c_name = raw_name.trim().to_string();
        let c_short = raw_short.trim().to_string();

        if !c_name.is_empty() {
            record_name_alias(normalize_group_name(&c_name), &cid);
            record_name_alias(c_name.to_uppercase(), &cid);
            record_name_alias(c_name.clone(), &cid);
            let base = extract_group_base(&c_name);
            if !base.is_empty() {
                record_name_alias(normalize_group_name(&base), &cid);
            }
        }
        if !c_short.is_empty() {
            record_name_alias(normalize_group_name(&c_short), &cid);
            record_name_alias(c_short.to_uppercase(), &cid);
            record_name_alias(c_short.clone(), &cid);
            let base = extract_group_base(&c_short);
            if !base.is_empty() {
                record_name_alias(normalize_group_name(&base), &cid);
            }
        }
        record_name_alias(cid.clone(), &cid);

        let rec = ClassRecord {
            id: cid.clone(),
            name: raw_name,
            short: raw_short,
        };
        classes_by_id.insert(cid, rec.clone());
        classes_vec.push(rec);
    }

    let class_name_entries: Vec<Vec<String>> = name_insert_order
        .into_iter()
        .filter_map(|k| classes_by_name.get(&k).map(|v| vec![k, v.clone()]))
        .collect();

    // Build schedulesByClassId preserving card encounter order
    let mut schedules_order: Vec<String> = Vec::with_capacity(raw_classes.len());
    let mut schedules_map: HashMap<String, BTreeMap<u32, BTreeMap<u32, Vec<ScheduleLesson>>>> =
        HashMap::with_capacity(raw_classes.len());
    let mut occupied_by_slot: HashMap<(u32, u32), HashSet<String>> = HashMap::with_capacity(48);

    for card in raw_cards {
        let lesson_id = value_to_string(card.get("lessonid"));
        let Some(lesson) = lesson_map.get(&lesson_id) else {
            continue;
        };

        let period_id = value_to_string(card.get("period"));
        let Some(&p_num) = periods_map.get(&period_id) else {
            continue;
        };

        let days_str = value_to_string(card.get("days"));
        let card_rooms = extract_str_array(card.get("classroomids"));

        // Occupied rooms matrix accumulation (for p_num in 1..=8)
        if (1..=8).contains(&p_num) && !card_rooms.is_empty() {
            let occ_duration = value_to_i32(card.get("durationperiods"))
                .or(lesson.duration_periods)
                .filter(|&d| d != 0)
                .unwrap_or(1);

            for d in 0u32..6u32 {
                if days_str.as_bytes().get(d as usize) == Some(&b'1') {
                    for offset in 0..occ_duration {
                        let current_p = p_num + offset;
                        if current_p > 8 {
                            break;
                        }
                        if current_p < 1 {
                            continue;
                        }
                        let set = occupied_by_slot
                            .entry((d, current_p as u32))
                            .or_insert_with(HashSet::new);
                        for rid in &card_rooms {
                            set.insert(rid.clone());
                        }
                    }
                }
            }
        }

        if lesson.class_ids.is_empty() {
            continue;
        }

        let duration = value_to_i32(card.get("durationperiods"))
            .or(lesson.duration_periods)
            .filter(|&d| d != 0)
            .unwrap_or(1);

        let weeks_bitmask = non_empty_str(card.get("weeks"))
            .unwrap_or_else(|| lesson.weeks.clone())
            .trim()
            .to_string();

        let week_parity = match weeks_bitmask.as_str() {
            "10" => "toq".to_string(),
            "01" => "juft".to_string(),
            _ => "all".to_string(),
        };

        let subgroup_name = if !lesson.group_ids.is_empty() {
            let parts: Vec<&str> = lesson
                .group_ids
                .iter()
                .filter_map(|gid| group_map.get(gid))
                .filter(|g| {
                    if g.entire_class || g.name.is_empty() {
                        return false;
                    }
                    let lower = g.name.to_lowercase();
                    !lower.contains("весь класс") && !lower.contains("butun")
                })
                .map(|g| g.name.as_str())
                .collect();
            parts.join(", ")
        } else if !lesson.group_names.is_empty() {
            lesson.group_names.join(", ")
        } else {
            String::new()
        };

        let subj = subjects_map.get(&lesson.subject_id);
        let subj_name = subj.map(|s| s.name.to_string()).unwrap_or_else(|| "?".to_string());
        let subj_color = subj
            .map(|s| s.color.to_string())
            .unwrap_or_else(|| "#CCCCCC".to_string());
        let subj_weight = subj.map(|s| s.weight).unwrap_or(1);

        let teacher_str = {
            let joined: Vec<&str> = lesson
                .teacher_ids
                .iter()
                .filter(|t| !t.is_empty())
                .map(|t| teachers_map.get(t).map(|s| s.as_ref()).unwrap_or(t.as_str()))
                .collect();
            if joined.is_empty() {
                "?".to_string()
            } else {
                joined.join(", ")
            }
        };

        let room_str = {
            let joined: Vec<&str> = card_rooms
                .iter()
                .filter(|r| !r.is_empty())
                .map(|r| {
                    rooms_map
                        .get(r)
                        .map(|(_, label)| {
                            if label.is_empty() {
                                r.as_str()
                            } else {
                                label.as_ref()
                            }
                        })
                        .unwrap_or(r.as_str())
                })
                .collect();
            if joined.is_empty() {
                "?".to_string()
            } else {
                joined.join(", ")
            }
        };

        for cid in &lesson.class_ids {
            if !schedules_map.contains_key(cid) {
                schedules_order.push(cid.clone());
            }
            let class_sched = schedules_map.entry(cid.clone()).or_insert_with(BTreeMap::new);

            for d in 0u32..6u32 {
                if days_str.as_bytes().get(d as usize) != Some(&b'1') {
                    continue;
                }
                let day_map = class_sched.entry(d).or_insert_with(BTreeMap::new);

                for offset in 0..duration {
                    let current_p = p_num + offset;
                    if current_p > 8 {
                        break;
                    }
                    if current_p < 1 {
                        continue;
                    }
                    let slot_list = day_map.entry(current_p as u32).or_insert_with(Vec::new);
                    slot_list.push(ScheduleLesson {
                        subject: subj_name.clone(),
                        color: subj_color.clone(),
                        weight: subj_weight,
                        teacher: teacher_str.clone(),
                        room: room_str.clone(),
                        subgroup: subgroup_name.clone(),
                        week_parity: week_parity.clone(),
                        weeks: weeks_bitmask.clone(),
                        duration,
                        is_continuation: offset > 0,
                    });
                }
            }
        }
    }

    // classNamesList in schedulesByClassId insertion order
    let mut class_names_list: Vec<String> = Vec::with_capacity(schedules_order.len());
    for cid in &schedules_order {
        if let Some(c) = classes_by_id.get(cid) {
            if !c.name.is_empty() && !c.name.contains("FAKULTET") && !c.name.contains("KURS") {
                class_names_list.push(c.name.trim().to_string());
            }
        }
    }

    // Compute schedule_json, inline SHA-256 hash (RST-05), and buildings via recoverable pool (RST-10)
    let build_entry = |cid: &String| -> Result<(ScheduleEntry, BuildingEntry), String> {
        let sched = schedules_map
            .get(cid)
            .ok_or_else(|| format!("Missing schedule for classId {cid}"))?;
        let schedule_json = serde_json::to_string(sched)
            .map_err(|e| format!("Failed to serialize schedule for {cid}: {e}"))?;
        let simplified = simplify_raw_schedule(sched);
        let schedule_hash = sha256_of_simplified(&simplified)?;

        let mut binos_set: HashSet<String> = HashSet::new();
        for day_map in sched.values() {
            for lessons in day_map.values() {
                for l in lessons {
                    if !l.room.is_empty()
                        && l.room != "?"
                        && !l.room.to_lowercase().contains("online")
                    {
                        for part in l.room.split(',') {
                            if let Some(loc) = parse_room_location(part.trim()) {
                                if !loc.bino.is_empty() {
                                    binos_set.insert(loc.bino);
                                }
                            }
                        }
                    }
                }
            }
        }

        let mut binos: Vec<String> = binos_set.into_iter().collect();
        binos.sort_by(|a, b| {
            if a == "Asosiy bino" && b != "Asosiy bino" {
                Ordering::Less
            } else if b == "Asosiy bino" && a != "Asosiy bino" {
                Ordering::Greater
            } else {
                natural_cmp(a, b)
            }
        });

        Ok((
            ScheduleEntry {
                class_id: cid.clone(),
                schedule_json,
                schedule_hash,
            },
            BuildingEntry {
                class_id: cid.clone(),
                buildings: binos,
            },
        ))
    };

    let schedules_and_buildings: Result<Vec<(ScheduleEntry, BuildingEntry)>, String> =
        match try_get_pool() {
            Ok(pool) => pool.install(|| schedules_order.par_iter().map(build_entry).collect()),
            Err(_) => schedules_order.iter().map(build_entry).collect(),
        };

    let pairs = schedules_and_buildings?;
    let mut schedules = Vec::with_capacity(pairs.len());
    let mut buildings = Vec::with_capacity(pairs.len());
    for (s, b) in pairs {
        schedules.push(s);
        buildings.push(b);
    }

    // emptyRoomsMatrix (6 days x 8 periods = 48 slots)
    let valid_rooms: Vec<(String, String)> = rooms_ordered
        .into_iter()
        .filter(|(_, name)| parse_room_location(name).is_some())
        .map(|(id, name)| (id, escape_room_html(&name)))
        .collect();

    let mut empty_rooms = Vec::with_capacity(48);
    for d in 0u32..6u32 {
        for p in 1u32..=8u32 {
            let slot_key = format!("{d}:{p}");
            let occupied = occupied_by_slot.get(&(d, p));
            let rooms: Vec<String> = valid_rooms
                .iter()
                .filter(|(id, _)| occupied.is_none_or(|set| !set.contains(id)))
                .map(|(_, escaped)| escaped.clone())
                .collect();
            empty_rooms.push(EmptyRoomEntry { slot_key, rooms });
        }
    }

    Ok(IndexedTimetableResult {
        default_num: resolved_default_num,
        classes: classes_vec,
        class_name_entries,
        class_names_list,
        schedules,
        buildings,
        empty_rooms,
        card_count: raw_cards.len() as u32,
        class_count: raw_classes.len() as u32,
        lesson_count: lesson_map.len() as u32,
    })
}

pub fn sha256_of_simplified(simplified: &SimplifiedScheduleMap) -> Result<String, String> {
    let serialized = serde_json::to_string(simplified)
        .map_err(|e| format!("Failed to serialize simplified schedule: {e}"))?;
    let mut hasher = Sha256::new();
    hasher.update(serialized.as_bytes());
    Ok(hex::encode(hasher.finalize()))
}

pub fn compute_schedule_hash_from_json(schedule_json: &str) -> Result<String, String> {
    let val: Value = serde_json::from_str(schedule_json)
        .map_err(|e| format!("Invalid schedule JSON: {e}"))?;
    if !val.is_object() {
        return Ok("empty".to_string());
    }
    let simplified = simplify_schedule_value(&val);
    sha256_of_simplified(&simplified)
}

fn default_true() -> bool {
    true
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchHashInputItem {
    pub class_id: String,
    pub schedule: Value,
    #[serde(default = "default_true")]
    pub include_simplified: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchHashOutputItem {
    pub class_id: String,
    pub hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub simplified: Option<SimplifiedScheduleMap>,
}

pub fn compute_hashes_batch_json(items_json: &str) -> Result<String, String> {
    let items: Vec<BatchHashInputItem> = serde_json::from_str(items_json)
        .map_err(|e| format!("Invalid batch hash input JSON: {e}"))?;

    let results: Result<Vec<BatchHashOutputItem>, String> = get_pool().install(|| {
        items
            .into_par_iter()
            .map(|item| {
                let simplified = simplify_schedule_value(&item.schedule);
                let hash = if item.schedule.is_object() {
                    sha256_of_simplified(&simplified)?
                } else {
                    "empty".to_string()
                };
                Ok(BatchHashOutputItem {
                    class_id: item.class_id,
                    hash,
                    simplified: if item.include_simplified {
                        Some(simplified)
                    } else {
                        None
                    },
                })
            })
            .collect()
    });

    let out = results?;
    serde_json::to_string(&out).map_err(|e| format!("Failed to serialize batch hash output: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_bounded_rayon_pool_threads() {
        let pool = try_get_pool().expect("pool init must succeed");
        let threads = pool.current_num_threads();
        assert!((1..=4).contains(&threads), "Expected 1..=4 threads, got {threads}");
    }

    #[test]
    fn test_decode_raw_bytes_rejects_oversized_payload() {
        let huge = vec![b' '; (MAX_DECOMPRESSED_BYTES as usize) + 1];
        let res = decode_raw_bytes(&huge);
        assert!(res.is_err(), "Oversized payload must be rejected cleanly");
    }

    #[test]
    fn test_natural_cmp_canonical_order() {
        // RST-08: Matches JS numeric localeCompare ordering
        assert_eq!(natural_cmp("M-2", "M-10"), Ordering::Less);
        assert_eq!(natural_cmp("M-10", "M-2"), Ordering::Greater);
        assert_eq!(natural_cmp("101-xona", "101-xona"), Ordering::Equal);
    }

    #[test]
    fn test_index_rejects_incomplete_dataset() {
        // RST-11: Guardrail rejects datasets below minimum class/card/lesson thresholds
        let tiny = br#"{"r":{"dbiAccessorRes":{"tables":[{"id":"classes","data_rows":[{"id":"1"}]},{"id":"cards","data_rows":[]},{"id":"lessons","data_rows":[]}]}}}"#;
        let res = index_timetable_from_bytes(tiny, "94");
        assert!(res.is_err(), "Incomplete dataset must be rejected");
        assert!(res.unwrap_err().contains("Incomplete EduPage dataset"));
    }
}

// Keep unused imports clean if needed
#[allow(dead_code)]
fn _unused_helper_check() -> Option<BTreeSet<String>> {
    let _ = simplify_raw_schedule;
    None
}
