use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// Raw EduPage lesson entry placed into a weekly schedule slot.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleLesson {
    pub subject: String,
    pub color: String,
    pub weight: i32,
    pub teacher: String,
    pub room: String,
    pub subgroup: String,
    pub week_parity: String,
    pub weeks: String,
    pub duration: i32,
    pub is_continuation: bool,
}

/// Simplified deterministic lesson representation used for SHA-256 hashing and diffing.
/// Field declaration order MUST match JS `getSimplifiedSchedule()` for identical JSON.stringify output:
/// `{ subject, teacher, room, subgroup, weekParity }`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SimplifiedLesson {
    #[serde(default)]
    pub subject: String,
    #[serde(default)]
    pub teacher: String,
    #[serde(default)]
    pub room: String,
    #[serde(default)]
    pub subgroup: String,
    #[serde(default, alias = "week_parity")]
    pub week_parity: String,
}

/// Day map: period ("1".."8") -> sorted lessons.
pub type SimplifiedDayMap = BTreeMap<u32, Vec<SimplifiedLesson>>;

/// Schedule map: day (0..5) -> SimplifiedDayMap.
pub type SimplifiedScheduleMap = BTreeMap<u32, SimplifiedDayMap>;

pub fn value_to_string(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

pub fn non_empty_str(v: Option<&Value>) -> Option<String> {
    let s = value_to_string(v);
    if s.trim().is_empty() {
        None
    } else {
        Some(s)
    }
}

pub fn value_to_i32(v: Option<&Value>) -> Option<i32> {
    match v {
        Some(Value::Number(n)) => n.as_i64().map(|x| x as i32),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return None;
            }
            // Match JS parseInt(s, 10) behavior: leading sign + digits
            let bytes = trimmed.as_bytes();
            let mut end = 0;
            if bytes[0] == b'-' || bytes[0] == b'+' {
                end = 1;
            }
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
            if end == 0 || (end == 1 && (bytes[0] == b'-' || bytes[0] == b'+')) {
                None
            } else {
                trimmed[..end].parse::<i32>().ok()
            }
        }
        _ => None,
    }
}

/// Zero-allocation tuple comparator (RST-09).
fn cmp_simplified_lessons(a: &SimplifiedLesson, b: &SimplifiedLesson) -> std::cmp::Ordering {
    (
        a.subject.as_str(),
        a.room.as_str(),
        a.teacher.as_str(),
        a.subgroup.as_str(),
        a.week_parity.as_str(),
    )
        .cmp(&(
            b.subject.as_str(),
            b.room.as_str(),
            b.teacher.as_str(),
            b.subgroup.as_str(),
            b.week_parity.as_str(),
        ))
}

/// Extracts a normalized, deterministic representation of a weekly schedule,
/// matching JS `getSimplifiedSchedule`.
pub fn simplify_schedule_value(schedule: &Value) -> SimplifiedScheduleMap {
    let mut simplified = SimplifiedScheduleMap::new();
    let Some(day_obj) = schedule.as_object() else {
        return simplified;
    };

    for d in 0u32..6u32 {
        let day_key = d.to_string();
        let Some(day_val) = day_obj.get(&day_key) else {
            continue;
        };
        let Some(periods_obj) = day_val.as_object() else {
            continue;
        };

        let mut day_map = SimplifiedDayMap::new();
        for (p_key, lessons_val) in periods_obj {
            let Ok(p_num) = p_key.trim().parse::<u32>() else {
                continue;
            };
            let mut list: Vec<SimplifiedLesson> = lessons_val
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| {
                            let obj = item.as_object()?;
                            let subject = value_to_string(obj.get("subject")).trim().to_string();
                            let teacher = value_to_string(obj.get("teacher")).trim().to_string();
                            let room = non_empty_str(obj.get("room"))
                                .or_else(|| non_empty_str(obj.get("classroom")))
                                .unwrap_or_default()
                                .trim()
                                .to_string();
                            let subgroup = value_to_string(obj.get("subgroup")).trim().to_string();
                            let week_parity = non_empty_str(obj.get("weekParity"))
                                .or_else(|| non_empty_str(obj.get("week_parity")))
                                .unwrap_or_default()
                                .trim()
                                .to_string();
                            Some(SimplifiedLesson {
                                subject,
                                teacher,
                                room,
                                subgroup,
                                week_parity,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();

            list.sort_by(cmp_simplified_lessons);
            day_map.insert(p_num, list);
        }

        if !day_map.is_empty() {
            simplified.insert(d, day_map);
        }
    }

    simplified
}

/// Converts a raw `ScheduleLesson` map into `SimplifiedScheduleMap`.
pub fn simplify_raw_schedule(raw_sched: &BTreeMap<u32, BTreeMap<u32, Vec<ScheduleLesson>>>) -> SimplifiedScheduleMap {
    let mut simplified = SimplifiedScheduleMap::new();
    for (&d, day_map) in raw_sched {
        if d >= 6 || day_map.is_empty() {
            continue;
        }
        let mut s_day = SimplifiedDayMap::new();
        for (&p, lessons) in day_map {
            let mut list: Vec<SimplifiedLesson> = lessons
                .iter()
                .map(|l| SimplifiedLesson {
                    subject: l.subject.trim().to_string(),
                    teacher: l.teacher.trim().to_string(),
                    room: l.room.trim().to_string(),
                    subgroup: l.subgroup.trim().to_string(),
                    week_parity: l.week_parity.trim().to_string(),
                })
                .collect();
            list.sort_by(cmp_simplified_lessons);
            s_day.insert(p, list);
        }
        if !s_day.is_empty() {
            simplified.insert(d, s_day);
        }
    }
    simplified
}
