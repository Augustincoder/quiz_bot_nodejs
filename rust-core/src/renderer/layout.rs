use std::collections::{HashMap, HashSet};

pub const DAY_W: f32 = 150.0;
pub const TITLE_H: f32 = 128.0;
pub const HDR_H: f32 = 124.0;
pub const CELL_H: f32 = 220.0;
pub const MARGIN: f32 = 9.0;
pub const TARGET_MIN_CELL_W: f32 = 350.0;

pub const TIMES: [&str; 8] = [
    "08:00–09:20",
    "09:30–10:50",
    "11:00–12:20",
    "13:00–14:20",
    "14:30–15:50",
    "16:00–17:20",
    "17:30–18:50",
    "19:00–20:20",
];

pub const DAY_NAMES: [&str; 6] = ["Dush", "Sesh", "Chor", "Pay", "Juma", "Shan"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LessonType {
    Lecture,
    Seminar,
    Lab,
    Practice,
    Spiritual,
    Other,
}

#[derive(Debug, Clone)]
pub struct RenderLesson {
    pub subject: String,
    pub teacher: String,
    pub room: String,
    pub weight: i32,
}

pub fn clean_subject_title(subject: &str) -> String {
    subject
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn take_chars(s: &str, count: usize) -> String {
    s.chars().take(count).collect()
}

pub fn wrap_text(text: &str, max_chars: usize) -> Vec<String> {
    if text.is_empty() || max_chars == 0 {
        return Vec::new();
    }
    let mut lines: Vec<String> = Vec::new();
    let mut current = String::new();

    for word in text.split(' ') {
        let safe = if word.chars().count() > max_chars {
            let mut s = take_chars(word, max_chars.saturating_sub(1));
            s.push('…');
            s
        } else {
            word.to_string()
        };

        let candidate_len = if current.is_empty() {
            safe.chars().count()
        } else {
            current.chars().count() + 1 + safe.chars().count()
        };

        if candidate_len <= max_chars {
            if !current.is_empty() {
                current.push(' ');
            }
            current.push_str(&safe);
        } else {
            if !current.is_empty() {
                lines.push(current);
            }
            current = safe;
        }
    }

    if !current.is_empty() {
        lines.push(current);
    }

    lines
}

pub fn trim_trailing_punct(s: &str) -> &str {
    s.trim_end_matches(['.', ',', ';', ':', ' '])
}

pub fn wrap_subject_text(text: &str, card_w: f32) -> (Vec<String>, f32) {
    let max_chars = ((card_w - 32.0) / 15.0).floor().max(1.0) as usize;
    let mut lines = wrap_text(text, max_chars);
    let mut f_size = 30.0f32;
    if lines.len() == 1 {
        f_size = 31.0;
    } else if lines.len() == 2 {
        f_size = 27.0;
    } else if lines.len() >= 3 {
        f_size = 24.0;
        if lines.len() > 3 {
            lines.truncate(3);
            let trimmed = trim_trailing_punct(&lines[2]).to_string();
            lines[2] = format!("{trimmed}…");
        }
    }
    (lines, f_size)
}

pub fn format_single_teacher(name: &str) -> String {
    let parts: Vec<&str> = name.trim().split_whitespace().collect();
    if parts.len() >= 2 {
        if let Some(initial) = parts[1].chars().next() {
            return format!("{} {}.", parts[0], initial);
        }
    }
    parts.first().copied().unwrap_or("").to_string()
}

pub fn parse_teachers(name: &str) -> Vec<String> {
    if name.trim().is_empty() {
        return Vec::new();
    }
    name.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(format_single_teacher)
        .collect()
}

pub fn format_room_banner(raw_room: &str, card_w: f32) -> (String, f32) {
    let mut room = strip_room_type_tags(raw_room.trim());
    room = strip_leading_xona(room.trim());
    let room = room.trim();

    let mut label = if room.is_empty() || room == "?" {
        "ANIQMAS".to_string()
    } else {
        room.to_uppercase()
    };

    let mut font_size = 30.0f32;
    let safe_w = card_w - 28.0;
    let char_ratio = 0.62f32;

    while font_size > 15.0 && (label.chars().count() as f32 * font_size * char_ratio) > safe_w {
        font_size -= 1.0;
    }

    if (label.chars().count() as f32 * font_size * char_ratio) > safe_w {
        let max_chars = (safe_w / (font_size * char_ratio)).floor().max(6.0) as usize;
        label = format!("{}…", take_chars(&label, max_chars.saturating_sub(1)));
    }

    (label, font_size)
}

fn strip_room_type_tags(input: &str) -> String {
    let mut out = input.to_string();
    for kw in ["maruza", "seminar", "amaliy", "lab"] {
        let mut search_from = 0usize;
        loop {
            let lower = out.to_ascii_lowercase();
            let Some(rel_idx) = lower[search_from..].find(kw) else {
                break;
            };
            let idx = search_from + rel_idx;
            let bytes = out.as_bytes();
            let left_boundary = idx == 0 || !is_word_byte(bytes[idx - 1]);
            let right_idx = idx + kw.len();
            let right_boundary = right_idx == bytes.len() || !is_word_byte(bytes[right_idx]);
            if !left_boundary || !right_boundary {
                search_from = idx + kw.len();
                continue;
            }

            let mut start = idx;
            if start > 0 && bytes[start - 1] == b'(' {
                start -= 1;
            }
            while start > 0 && bytes[start - 1].is_ascii_whitespace() {
                start -= 1;
            }
            let mut end = right_idx;
            if end < out.len() && bytes[end] == b')' {
                end += 1;
            }
            while end < out.len() && bytes[end].is_ascii_whitespace() {
                end += 1;
            }
            let prefix_ws = start > 0 && end < out.len();
            let mut next = String::with_capacity(out.len());
            next.push_str(&out[..start]);
            if prefix_ws {
                next.push(' ');
            }
            next.push_str(&out[end..]);
            out = next;
            search_from = 0;
        }
    }
    out
}

fn strip_leading_xona(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("xona") {
        let offset = input.len() - rest.len();
        let trimmed = input[offset..].trim_start_matches([':', '-', ' ', '\t']);
        trimmed.to_string()
    } else {
        input.to_string()
    }
}

fn contains_word_ci(lower: &str, word: &str) -> bool {
    let bytes = lower.as_bytes();
    let wbytes = word.as_bytes();
    if wbytes.is_empty() || bytes.len() < wbytes.len() {
        return false;
    }
    let mut start = 0;
    while let Some(pos) = lower[start..].find(word) {
        let abs = start + pos;
        let left_ok = abs == 0 || !is_word_byte(bytes[abs - 1]);
        let right_idx = abs + wbytes.len();
        let right_ok = right_idx == bytes.len() || !is_word_byte(bytes[right_idx]);
        if left_ok && right_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn extract_paren_segments(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut search = s;
    while let Some(open) = search.find('(') {
        let after = &search[open + 1..];
        if let Some(close) = after.find(')') {
            out.push(&after[..close]);
            search = &after[close + 1..];
        } else {
            break;
        }
    }
    out
}

fn is_maruza_token(tok: &str) -> bool {
    if tok == "ma" || tok == "lk" || tok == "lek" || tok == "lektsiya" || tok == "leksiya"
        || tok == "лек" || tok == "ма"
    {
        return true;
    }
    for sep in ["'", "ʼ", "`", "‘", "’"] {
        if tok == format!("ma{sep}ruza") {
            return true;
        }
    }
    tok == "maruza"
}

pub fn get_lesson_type(subject: &str) -> LessonType {
    if subject.is_empty() {
        return LessonType::Other;
    }
    let lower = subject.to_lowercase();
    let parens = extract_paren_segments(&lower);

    if parens
        .iter()
        .any(|p| matches!(*p, "lab" | "laboratoriya" | "лаб"))
        || contains_word_ci(&lower, "lab")
        || contains_word_ci(&lower, "laboratoriya")
        || contains_word_ci(&lower, "labaratoriya")
    {
        return LessonType::Lab;
    }

    if parens
        .iter()
        .any(|p| matches!(*p, "amal" | "amaliy" | "praktika"))
        || contains_word_ci(&lower, "amaliy")
        || contains_word_ci(&lower, "praktika")
    {
        return LessonType::Practice;
    }

    if parens
        .iter()
        .any(|p| matches!(*p, "sem" | "pr" | "seminar" | "сем"))
        || contains_word_ci(&lower, "seminar")
    {
        return LessonType::Seminar;
    }

    if parens.iter().any(|p| is_maruza_token(p))
        || contains_word_ci(&lower, "leksiya")
        || contains_word_ci(&lower, "lektsiya")
        || lower.contains("ma'ruza")
        || lower.contains("ma‘ruza")
        || lower.contains("ma’ruza")
        || lower.contains("maʼruza")
        || lower.contains("maruza")
    {
        return LessonType::Lecture;
    }

    if parens.iter().any(|p| {
        matches!(
            *p,
            "ma'naviyat" | "manaviyat" | "tyutorlik" | "tyutorlik soati"
        )
    }) {
        return LessonType::Spiritual;
    }

    LessonType::Other
}

pub fn get_lesson_badge(lesson_type: LessonType, raw_subject: &str) -> String {
    match lesson_type {
        LessonType::Lecture => "MA'RUZA".to_string(),
        LessonType::Seminar => "SEMINAR".to_string(),
        LessonType::Lab => "LABORATORIYA".to_string(),
        LessonType::Practice => "AMALIY".to_string(),
        LessonType::Spiritual => "MA'NAVIYAT".to_string(),
        LessonType::Other => {
            if let Some(open) = raw_subject.find('(') {
                let after = &raw_subject[open + 1..];
                if let Some(close) = after.find(')') {
                    let inner = &after[..close];
                    if inner.chars().count() <= 12 && !inner.is_empty() {
                        return inner.to_uppercase().trim().to_string();
                    }
                }
            }
            "DARS".to_string()
        }
    }
}

fn clean_for_clustering(s: &str) -> String {
    let lower = s.to_lowercase();
    let mut no_parens = String::with_capacity(lower.len());
    let mut depth = 0usize;
    for ch in lower.chars() {
        if ch == '(' {
            depth += 1;
        } else if ch == ')' && depth > 0 {
            depth -= 1;
        } else if depth == 0 {
            if ch.is_ascii_alphanumeric()
                || ('\u{0400}'..='\u{04FF}').contains(&ch)
                || ch.is_whitespace()
            {
                no_parens.push(ch);
            } else {
                no_parens.push(' ');
            }
        }
    }
    no_parens.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn words_match(w1: &str, w2: &str) -> bool {
    if w1 == w2 {
        return true;
    }
    if w1.chars().count() >= 3 && w2.chars().count() >= 3 {
        if w1.starts_with(w2) || w2.starts_with(w1) {
            return true;
        }
    }
    false
}

fn are_same_subject(s1: &str, s2: &str) -> bool {
    let c1 = clean_for_clustering(s1);
    let c2 = clean_for_clustering(s2);
    if c1 == c2 {
        return true;
    }

    let words1: Vec<&str> = c1.split(' ').filter(|w| w.chars().count() >= 2).collect();
    let words2: Vec<&str> = c2.split(' ').filter(|w| w.chars().count() >= 2).collect();
    if words1.is_empty() || words2.is_empty() {
        return false;
    }

    let mut matches = 0usize;
    for w1 in &words1 {
        if words2.iter().any(|w2| words_match(w1, w2)) {
            matches += 1;
        }
    }

    let min_words = words1.len().min(words2.len());
    if min_words <= 2 {
        let max_words = words1.len().max(words2.len()) as f32;
        return matches >= min_words && (matches as f32 / max_words >= 0.5);
    }

    let ratio1 = matches as f32 / words1.len() as f32;
    let ratio2 = matches as f32 / words2.len() as f32;
    matches >= 2 && (ratio1 >= 0.6 || ratio2 >= 0.6)
}

pub fn cluster_subjects(
    schedule: &[Vec<Vec<RenderLesson>>; 6],
) -> HashMap<String, usize> {
    let mut seen = HashSet::new();
    let mut all_subjects = Vec::new();
    for day in schedule {
        for period_lessons in day {
            for l in period_lessons {
                let t = l.subject.trim();
                if !t.is_empty() && seen.insert(t.to_string()) {
                    all_subjects.push(t.to_string());
                }
            }
        }
    }

    let mut clusters: Vec<Vec<String>> = Vec::new();
    for subj in all_subjects {
        let mut added = false;
        for cluster in &mut clusters {
            if cluster.iter().any(|existing| are_same_subject(existing, &subj)) {
                cluster.push(subj.clone());
                added = true;
                break;
            }
        }
        if !added {
            clusters.push(vec![subj]);
        }
    }

    let mut map = HashMap::new();
    for (idx, cluster) in clusters.into_iter().enumerate() {
        for s in cluster {
            map.insert(s.to_lowercase(), idx);
        }
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_strip_room_type_tags_respects_word_boundaries() {
        let (label, _) = format_room_banner("Laboratoriya 204", 350.0);
        assert_eq!(label, "LABORATORIYA 204");

        let (label2, _) = format_room_banner("204 (lab)", 350.0);
        assert_eq!(label2, "204");

        let (label3, _) = format_room_banner("301 seminar", 350.0);
        assert_eq!(label3, "301");
    }
}
