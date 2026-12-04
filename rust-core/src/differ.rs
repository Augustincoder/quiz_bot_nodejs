use crate::models::{simplify_schedule_value, SimplifiedLesson, SimplifiedScheduleMap};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeSet;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind")]
pub enum LessonChange {
    #[serde(rename = "ROOM_AND_TEACHER", rename_all = "camelCase")]
    RoomAndTeacher {
        subject: String,
        from_room: String,
        to_room: String,
        from_teacher: String,
        to_teacher: String,
    },
    #[serde(rename = "ROOM", rename_all = "camelCase")]
    Room {
        subject: String,
        from: String,
        to: String,
    },
    #[serde(rename = "TEACHER", rename_all = "camelCase")]
    Teacher {
        subject: String,
        from: String,
        to: String,
    },
    #[serde(rename = "SUBJECT", rename_all = "camelCase")]
    Subject { from: String, to: String },
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type")]
pub enum ScheduleDiffItem {
    #[serde(rename = "SCHEDULE_FULL_OVERVIEW")]
    FullOverview { schedule: SimplifiedScheduleMap },

    #[serde(rename = "MODIFIED", rename_all = "camelCase")]
    Modified {
        day_idx: u32,
        period: u32,
        changes: Vec<LessonChange>,
    },

    #[serde(rename = "LESSON_MOVED", rename_all = "camelCase")]
    LessonMoved {
        subject: String,
        from_day: u32,
        from_period: u32,
        to_day: u32,
        to_period: u32,
        from_room: String,
        to_room: String,
        teacher: String,
    },

    #[serde(rename = "LESSON_CANCELLED", rename_all = "camelCase")]
    LessonCancelled {
        day_idx: u32,
        period: u32,
        old_lessons: Vec<SimplifiedLesson>,
    },

    #[serde(rename = "LESSON_ADDED", rename_all = "camelCase")]
    LessonAdded {
        day_idx: u32,
        period: u32,
        new_lessons: Vec<SimplifiedLesson>,
    },
}

struct UnmatchedLesson {
    day_idx: u32,
    period: u32,
    lesson: SimplifiedLesson,
}

/// Computes semantic schedule diffs matching JS `diffGroupSchedules` 1:1.
pub fn diff_simplified_schedules(
    old_simple: &SimplifiedScheduleMap,
    new_simple: &SimplifiedScheduleMap,
) -> Vec<ScheduleDiffItem> {
    if old_simple.is_empty() && !new_simple.is_empty() {
        return vec![ScheduleDiffItem::FullOverview {
            schedule: new_simple.clone(),
        }];
    }

    let mut diffs: Vec<ScheduleDiffItem> = Vec::new();
    let mut unmatched_old: Vec<UnmatchedLesson> = Vec::new();
    let mut unmatched_new: Vec<UnmatchedLesson> = Vec::new();

    for d in 0u32..6u32 {
        let old_day = old_simple.get(&d);
        let new_day = new_simple.get(&d);

        let mut all_periods: BTreeSet<u32> = BTreeSet::new();
        if let Some(od) = old_day {
            all_periods.extend(od.keys().copied());
        }
        if let Some(nd) = new_day {
            all_periods.extend(nd.keys().copied());
        }

        for p in all_periods {
            let mut old_lessons: Vec<SimplifiedLesson> = old_day
                .and_then(|od| od.get(&p))
                .cloned()
                .unwrap_or_default();
            let mut new_lessons: Vec<SimplifiedLesson> = new_day
                .and_then(|nd| nd.get(&p))
                .cloned()
                .unwrap_or_default();

            // 1. Match identical lessons first (subject, room, teacher)
            let mut i = old_lessons.len();
            while i > 0 {
                i -= 1;
                let o = &old_lessons[i];
                if let Some(match_idx) = new_lessons.iter().position(|n| {
                    n.subject == o.subject && n.room == o.room && n.teacher == o.teacher
                }) {
                    old_lessons.remove(i);
                    new_lessons.remove(match_idx);
                }
            }

            // 2. Match same subject in same period
            let mut i = old_lessons.len();
            while i > 0 {
                i -= 1;
                let o_subj = old_lessons[i].subject.clone();
                if let Some(match_idx) = new_lessons.iter().position(|n| n.subject == o_subj) {
                    let o = old_lessons.remove(i);
                    let n = new_lessons.remove(match_idx);
                    let mut changes = Vec::new();
                    if o.room != n.room && o.teacher != n.teacher {
                        changes.push(LessonChange::RoomAndTeacher {
                            subject: o.subject,
                            from_room: o.room,
                            to_room: n.room,
                            from_teacher: o.teacher,
                            to_teacher: n.teacher,
                        });
                    } else if o.room != n.room {
                        changes.push(LessonChange::Room {
                            subject: o.subject,
                            from: o.room,
                            to: n.room,
                        });
                    } else if o.teacher != n.teacher {
                        changes.push(LessonChange::Teacher {
                            subject: o.subject,
                            from: o.teacher,
                            to: n.teacher,
                        });
                    }
                    if !changes.is_empty() {
                        diffs.push(ScheduleDiffItem::Modified {
                            day_idx: d,
                            period: p,
                            changes,
                        });
                    }
                }
            }

            // 3. Match same teacher in same period (subject changes)
            let mut i = old_lessons.len();
            while i > 0 {
                i -= 1;
                let o_teacher = old_lessons[i].teacher.clone();
                if !o_teacher.is_empty() && o_teacher != "?" {
                    if let Some(match_idx) = new_lessons.iter().position(|n| n.teacher == o_teacher)
                    {
                        let o = old_lessons.remove(i);
                        let n = new_lessons.remove(match_idx);
                        diffs.push(ScheduleDiffItem::Modified {
                            day_idx: d,
                            period: p,
                            changes: vec![LessonChange::Subject {
                                from: o.subject,
                                to: n.subject,
                            }],
                        });
                    }
                }
            }

            // 4. Collect remaining unmatched for cross-period rescheduling
            for l in old_lessons {
                unmatched_old.push(UnmatchedLesson {
                    day_idx: d,
                    period: p,
                    lesson: l,
                });
            }
            for l in new_lessons {
                unmatched_new.push(UnmatchedLesson {
                    day_idx: d,
                    period: p,
                    lesson: l,
                });
            }
        }
    }

    // 5. Cross-period / Cross-day Rescheduling Detection
    let mut i = unmatched_old.len();
    while i > 0 {
        i -= 1;
        let o_subj = unmatched_old[i].lesson.subject.clone();
        if let Some(match_idx) = unmatched_new
            .iter()
            .position(|n| n.lesson.subject == o_subj)
        {
            let o_item = unmatched_old.remove(i);
            let n_item = unmatched_new.remove(match_idx);
            let teacher = if !n_item.lesson.teacher.is_empty() {
                n_item.lesson.teacher
            } else {
                o_item.lesson.teacher
            };
            diffs.push(ScheduleDiffItem::LessonMoved {
                subject: o_item.lesson.subject,
                from_day: o_item.day_idx,
                from_period: o_item.period,
                to_day: n_item.day_idx,
                to_period: n_item.period,
                from_room: o_item.lesson.room,
                to_room: n_item.lesson.room,
                teacher,
            });
        }
    }

    // 6. Pure cancelled or pure added
    for o_item in unmatched_old {
        diffs.push(ScheduleDiffItem::LessonCancelled {
            day_idx: o_item.day_idx,
            period: o_item.period,
            old_lessons: vec![o_item.lesson],
        });
    }

    for n_item in unmatched_new {
        diffs.push(ScheduleDiffItem::LessonAdded {
            day_idx: n_item.day_idx,
            period: n_item.period,
            new_lessons: vec![n_item.lesson],
        });
    }

    diffs
}

pub fn diff_schedules_json(old_json: &str, new_json: &str) -> Result<String, String> {
    let old_val: Value =
        serde_json::from_str(old_json).map_err(|e| format!("Invalid old schedule JSON: {e}"))?;
    let new_val: Value =
        serde_json::from_str(new_json).map_err(|e| format!("Invalid new schedule JSON: {e}"))?;

    let old_simple = simplify_schedule_value(&old_val);
    let new_simple = simplify_schedule_value(&new_val);
    let diffs = diff_simplified_schedules(&old_simple, &new_simple);

    serde_json::to_string(&diffs).map_err(|e| format!("Failed to serialize diffs: {e}"))
}
