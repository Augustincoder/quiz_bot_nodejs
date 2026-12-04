use std::borrow::Cow;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomLocation {
    pub bino: String,
    pub qavat: String,
}

fn map_cyrillic_lookalike(ch: char) -> char {
    match ch {
        '\u{0410}' | '\u{0430}' => 'A', // А, а
        '\u{0412}' | '\u{0432}' => 'B', // В, в
        '\u{0421}' | '\u{0441}' => 'C', // С, с
        '\u{0415}' | '\u{0435}' => 'E', // Е, е
        '\u{041D}' | '\u{043D}' => 'H', // Н, н
        '\u{041A}' | '\u{043A}' => 'K', // К, к
        '\u{041C}' | '\u{043C}' => 'M', // М, м
        '\u{041E}' | '\u{043E}' => 'O', // О, о
        '\u{0420}' | '\u{0440}' => 'P', // Р, р
        '\u{0422}' | '\u{0442}' => 'T', // Т, т
        '\u{0425}' | '\u{0445}' => 'X', // Х, х
        '\u{0423}' | '\u{0443}' => 'U', // У, у
        '\u{0406}' | '\u{0456}' => 'I', // І, і
        _ => ch,
    }
}

/// Transliterates Cyrillic lookalikes in `\u{0400}..=\u{04FF}` into Latin equivalents.
pub fn transliterate_cyrillic(input: &str) -> Cow<'_, str> {
    if !input.chars().any(|c| ('\u{0400}'..='\u{04FF}').contains(&c)) {
        return Cow::Borrowed(input);
    }
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if ('\u{0400}'..='\u{04FF}').contains(&ch) {
            out.push(map_cyrillic_lookalike(ch));
        } else {
            out.push(ch);
        }
    }
    Cow::Owned(out)
}

/// Normalizes a class/group string for O(1) hash lookups, matching JS `normalizeGroupName`.
pub fn normalize_group_name(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let transliterated = transliterate_cyrillic(input);
    let mut clean = String::with_capacity(transliterated.len());
    for ch in transliterated.chars() {
        for uc in ch.to_uppercase() {
            if uc.is_ascii_uppercase() || uc.is_ascii_digit() {
                clean.push(uc);
            }
        }
    }

    // Match ^([A-Z]+\d+)([IRK])(\d{2})$ -> $1$3$2
    let bytes = clean.as_bytes();
    let len = bytes.len();
    if len >= 5 && bytes[len - 1].is_ascii_digit() && bytes[len - 2].is_ascii_digit() {
        let track = bytes[len - 3];
        if matches!(track, b'I' | b'R' | b'K') {
            let prefix_end = len - 3;
            let mut idx = 0;
            while idx < prefix_end && bytes[idx].is_ascii_uppercase() {
                idx += 1;
            }
            let has_letters = idx > 0;
            let mut digit_idx = idx;
            while digit_idx < prefix_end && bytes[digit_idx].is_ascii_digit() {
                digit_idx += 1;
            }
            let has_digits = digit_idx > idx;
            if has_letters && has_digits && digit_idx == prefix_end {
                let mut swapped = String::with_capacity(len);
                swapped.push_str(&clean[..prefix_end]);
                swapped.push_str(&clean[len - 2..]);
                swapped.push(track as char);
                return swapped;
            }
        }
    }

    clean
}

/// Extracts base group name without graduation year suffix, matching JS `extractGroupBase`.
pub fn extract_group_base(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let bytes = input.as_bytes();
    let len = bytes.len();

    // Case 1: /DDa (4 bytes at end)
    if len >= 4
        && bytes[len - 4] == b'/'
        && bytes[len - 3].is_ascii_digit()
        && bytes[len - 2].is_ascii_digit()
        && bytes[len - 1].is_ascii_alphabetic()
    {
        let mut out = String::with_capacity(len - 3);
        out.push_str(&input[..len - 4]);
        out.push(bytes[len - 1] as char);
        return out;
    }

    // Case 2: /DD (3 bytes at end)
    if len >= 3
        && bytes[len - 3] == b'/'
        && bytes[len - 2].is_ascii_digit()
        && bytes[len - 1].is_ascii_digit()
    {
        return input[..len - 3].to_string();
    }

    input.to_string()
}

/// Helper: finds the first digit `d` matching `(\d)(?:\d{2}|-\d+)` in `s`.
fn find_floor_digit_pattern(s: &str) -> Option<char> {
    let bytes = s.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i].is_ascii_digit() {
            // Check \d{2}
            if i + 2 < bytes.len() && bytes[i + 1].is_ascii_digit() && bytes[i + 2].is_ascii_digit()
            {
                return Some(bytes[i] as char);
            }
            // Check -\d+
            if i + 2 < bytes.len() && bytes[i + 1] == b'-' && bytes[i + 2].is_ascii_digit() {
                return Some(bytes[i] as char);
            }
        }
    }
    None
}

/// Helper: finds first `(\d)\d{2}` in `s`.
fn find_3digit_floor(s: &str) -> Option<char> {
    let bytes = s.as_bytes();
    if bytes.len() < 3 {
        return None;
    }
    for i in 0..=bytes.len() - 3 {
        if bytes[i].is_ascii_digit()
            && bytes[i + 1].is_ascii_digit()
            && bytes[i + 2].is_ascii_digit()
        {
            return Some(bytes[i] as char);
        }
    }
    None
}

fn find_first_digit(s: &str) -> Option<char> {
    s.bytes().find(|b| b.is_ascii_digit()).map(|b| b as char)
}

fn find_first_digits_run(s: &str) -> Option<&str> {
    let bytes = s.as_bytes();
    let start = bytes.iter().position(|b| b.is_ascii_digit())?;
    let mut end = start;
    while end < bytes.len() && bytes[end].is_ascii_digit() {
        end += 1;
    }
    Some(&s[start..end])
}

fn leading_ascii_digits(s: &str) -> Option<(&str, &str)> {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 {
        None
    } else {
        Some((&s[..i], &s[i..]))
    }
}

fn contains_ascii_ci(haystack: &str, needle_lower: &str) -> bool {
    haystack.to_ascii_lowercase().contains(needle_lower)
}

/// Parses building and floor information from classroom code, matching JS `parseRoomLocation`.
pub fn parse_room_location(xona: &str) -> Option<RoomLocation> {
    let trimmed = xona.trim();
    if trimmed.is_empty() || matches!(trimmed, "?" | "-" | "--" | "---") {
        return None;
    }
    if contains_ascii_ci(trimmed, "online") {
        return None;
    }

    let clean_cow = transliterate_cyrillic(trimmed);
    let clean = clean_cow.as_ref();
    let clean_lower = clean.to_ascii_lowercase();

    // 1. ^(\d+)-bochka
    if let Some((num, rest)) = leading_ascii_digits(&clean_lower) {
        if rest.starts_with("-bochka") {
            let q = find_3digit_floor(clean).unwrap_or('1');
            return Some(RoomLocation {
                bino: format!("{num}-bochka"),
                qavat: format!("{q}-qavat"),
            });
        }
    }

    // 2. ^(\d+)-bino
    if let Some((num, rest)) = leading_ascii_digits(&clean_lower) {
        if rest.starts_with("-bino") {
            let q = find_floor_digit_pattern(clean).unwrap_or('1');
            return Some(RoomLocation {
                bino: format!("{num}-bino"),
                qavat: format!("{q}-qavat"),
            });
        }
    }

    // 3. ^(\d+)/+(.*)
    if let Some((b_num, rest)) = leading_ascii_digits(clean) {
        if rest.starts_with('/') {
            let rest_after_slashes = rest.trim_start_matches('/');
            let bino = if b_num == "1" {
                "4-bino".to_string()
            } else {
                format!("{b_num}-bino")
            };
            let q_num = find_floor_digit_pattern(rest_after_slashes)
                .or_else(|| find_first_digit(rest_after_slashes))
                .unwrap_or('1');
            return Some(RoomLocation {
                bino,
                qavat: format!("{q_num}-qavat"),
            });
        }
    }

    // 4. ^(\d)(\d{2})[-\s]*([A-Za-z])$
    {
        let bytes = clean.as_bytes();
        if bytes.len() >= 4
            && bytes[0].is_ascii_digit()
            && bytes[1].is_ascii_digit()
            && bytes[2].is_ascii_digit()
            && bytes[bytes.len() - 1].is_ascii_alphabetic()
        {
            let middle = &bytes[3..bytes.len() - 1];
            if middle.iter().all(|b| *b == b'-' || b.is_ascii_whitespace()) {
                let letter = (bytes[bytes.len() - 1] as char).to_ascii_uppercase();
                let floor = bytes[0] as char;
                return Some(RoomLocation {
                    bino: format!("{letter}-bino"),
                    qavat: format!("{floor}-qavat"),
                });
            }
        }
    }

    // 5. ^(\d+)-(.*)
    if let Some((b_num, rest)) = leading_ascii_digits(clean) {
        if let Some(after_dash) = rest.strip_prefix('-') {
            let q_num = find_floor_digit_pattern(after_dash)
                .or_else(|| find_first_digit(after_dash))
                .unwrap_or('1');
            return Some(RoomLocation {
                bino: format!("{b_num}-bino"),
                qavat: format!("{q_num}-qavat"),
            });
        }
    }

    // 6. ^([A-Za-z])-(\d)(?:\d{2}|-\d+)
    {
        let bytes = clean.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b'-' {
            if let Some(q) = find_floor_digit_pattern(&clean[2..]) {
                // Must start right at index 2
                if clean.as_bytes().get(2).is_some_and(|b| b.is_ascii_digit()) {
                    let is_direct = (bytes.len() >= 5
                        && bytes[2].is_ascii_digit()
                        && bytes[3].is_ascii_digit()
                        && bytes[4].is_ascii_digit())
                        || (bytes.len() >= 5
                            && bytes[2].is_ascii_digit()
                            && bytes[3] == b'-'
                            && bytes[4].is_ascii_digit());
                    if is_direct {
                        let _ = q;
                        return Some(RoomLocation {
                            bino: format!("{}-bino", (bytes[0] as char).to_ascii_uppercase()),
                            qavat: format!("{}-qavat", bytes[2] as char),
                        });
                    }
                }
            }
        }
    }

    // 7. ^([A-Za-z])\s*bino\s*(\d)(?:\d{2}|-\d+)
    {
        let bytes = clean_lower.as_bytes();
        if !bytes.is_empty() && bytes[0].is_ascii_alphabetic() {
            let mut idx = 1;
            while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
                idx += 1;
            }
            if clean_lower[idx..].starts_with("bino") {
                idx += 4;
                while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
                    idx += 1;
                }
                if idx + 2 < bytes.len() && bytes[idx].is_ascii_digit() {
                    let valid_tail = (bytes[idx + 1].is_ascii_digit()
                        && bytes[idx + 2].is_ascii_digit())
                        || (bytes[idx + 1] == b'-' && bytes[idx + 2].is_ascii_digit());
                    if valid_tail {
                        return Some(RoomLocation {
                            bino: format!("{}-bino", (bytes[0] as char).to_ascii_uppercase()),
                            qavat: format!("{}-qavat", bytes[idx] as char),
                        });
                    }
                }
            }
        }
    }

    // 8. ^(\d+)\s*korpus\s*(\d)(\d{2})
    if let Some((b_num, rest)) = leading_ascii_digits(&clean_lower) {
        let rest_ws = rest.trim_start();
        if let Some(after_korpus) = rest_ws.strip_prefix("korpus") {
            let after_ws = after_korpus.trim_start();
            let ab = after_ws.as_bytes();
            if ab.len() >= 3
                && ab[0].is_ascii_digit()
                && ab[1].is_ascii_digit()
                && ab[2].is_ascii_digit()
            {
                let bino = if b_num == "1" {
                    "4-bino".to_string()
                } else {
                    format!("{b_num}-bino")
                };
                return Some(RoomLocation {
                    bino,
                    qavat: format!("{}-qavat", ab[0] as char),
                });
            }
        }
    }

    // 9. ^litsey
    if clean_lower.starts_with("litsey") {
        let bytes = clean.as_bytes();
        let mut q = '1';
        if bytes.len() >= 2 {
            for i in 0..bytes.len() - 1 {
                if bytes[i].is_ascii_digit() && bytes[i + 1].is_ascii_alphabetic() {
                    q = bytes[i] as char;
                    break;
                }
            }
        }
        return Some(RoomLocation {
            bino: "Litsey".to_string(),
            qavat: format!("{q}-qavat"),
        });
    }

    // 10. rektorat / 1[24]etaj / xitoy\s*tili
    {
        let is_rektorat = clean_lower.contains("rektorat")
            || clean_lower.contains("12etaj")
            || clean_lower.contains("14etaj")
            || contains_xitoy_tili(&clean_lower);
        if is_rektorat {
            let q = find_first_digits_run(clean).unwrap_or("1");
            return Some(RoomLocation {
                bino: "Rektorat".to_string(),
                qavat: format!("{q}-qavat"),
            });
        }
    }

    // 11. sport\s*zal
    if contains_sport_zal(&clean_lower) {
        return Some(RoomLocation {
            bino: "Sportzal".to_string(),
            qavat: "1-qavat".to_string(),
        });
    }

    // 12. asosiy
    if clean_lower.contains("asosiy") {
        let q = clean.chars().next().unwrap_or('1');
        return Some(RoomLocation {
            bino: "Asosiy bino".to_string(),
            qavat: format!("{q}-qavat"),
        });
    }

    None
}

fn contains_xitoy_tili(lower: &str) -> bool {
    let mut search = lower;
    while let Some(pos) = search.find("xitoy") {
        let after = search[pos + "xitoy".len()..].trim_start();
        if after.starts_with("tili") {
            return true;
        }
        search = &search[pos + "xitoy".len()..];
    }
    false
}

fn contains_sport_zal(lower: &str) -> bool {
    let mut search = lower;
    while let Some(pos) = search.find("sport") {
        let after = search[pos + "sport".len()..].trim_start();
        if after.starts_with("zal") {
            return true;
        }
        search = &search[pos + "sport".len()..];
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_group() {
        assert_eq!(normalize_group_name("BHA-56i/24"), "BHA5624I");
        assert_eq!(normalize_group_name("BHA-56/24i"), "BHA5624I");
        assert_eq!(normalize_group_name("MMТ-20/23"), "MMT2023");
    }

    #[test]
    fn test_parse_room() {
        assert_eq!(
            parse_room_location("1/111"),
            Some(RoomLocation {
                bino: "4-bino".into(),
                qavat: "1-qavat".into()
            })
        );
        assert_eq!(
            parse_room_location("1 korpus 211 xona"),
            Some(RoomLocation {
                bino: "4-bino".into(),
                qavat: "2-qavat".into()
            })
        );
        assert_eq!(parse_room_location("E-ma'ruzalar zali"), None);
    }
}
