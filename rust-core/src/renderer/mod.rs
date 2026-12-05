pub mod layout;
pub mod palettes;

use cosmic_text::{
    fontdb, Attrs, Buffer as TextBuffer, Family, FontSystem, Metrics, Shaping, SwashCache, Weight,
};
use layout::{
    clean_subject_title, cluster_subjects, format_room_banner, get_lesson_badge, get_lesson_type,
    parse_teachers, trim_trailing_punct, wrap_subject_text, LessonType, RenderLesson, CELL_H,
    DAY_NAMES, DAY_W, HDR_H, MARGIN, TARGET_MIN_CELL_W, TIMES, TITLE_H,
};
use palettes::{resolve_theme, CardColorSet, ThemeConfig, DAY_DOT_COLORS};
use serde_json::Value;
use std::collections::HashSet;
use std::sync::{Arc, Mutex, OnceLock};
use tiny_skia::{
    Color as SkiaColor, FillRule, LineCap, Paint, PathBuilder, Pixmap, Rect, Stroke, Transform,
};

static INTER_REGULAR: &[u8] = include_bytes!("../../../assets/fonts/Inter-Regular.otf");
static INTER_SEMIBOLD: &[u8] = include_bytes!("../../../assets/fonts/Inter-SemiBold.otf");
static INTER_BOLD: &[u8] = include_bytes!("../../../assets/fonts/Inter-Bold.otf");

struct FontEngine {
    font_system: FontSystem,
    supported_primary_id: Option<fontdb::ID>,
    render_count: u64,
}

static FONT_ENGINE: OnceLock<Mutex<FontEngine>> = OnceLock::new();

fn create_font_engine() -> FontEngine {
    let mut db = fontdb::Database::new();
    db.load_font_source(fontdb::Source::Binary(Arc::new(INTER_REGULAR)));
    db.load_font_source(fontdb::Source::Binary(Arc::new(INTER_SEMIBOLD)));
    db.load_font_source(fontdb::Source::Binary(Arc::new(INTER_BOLD)));
    db.set_sans_serif_family("Inter");

    let primary_id = db.faces().next().map(|f| f.id);
    let mut font_system = FontSystem::new_with_locale_and_db("en-US".to_string(), db);
    if let Some(id) = primary_id {
        let _ = font_system.get_font(id);
    }

    FontEngine {
        font_system,
        supported_primary_id: primary_id,
        render_count: 0,
    }
}

fn get_font_engine() -> &'static Mutex<FontEngine> {
    FONT_ENGINE.get_or_init(|| Mutex::new(create_font_engine()))
}

fn map_uzbek_cyrillic_fallback(ch: char) -> Option<char> {
    match ch {
        'Қ' => Some('К'),
        'қ' => Some('к'),
        'Ғ' => Some('Г'),
        'ғ' => Some('г'),
        'Ҳ' => Some('Х'),
        'ҳ' => Some('х'),
        'Ў' => Some('У'),
        'ў' => Some('у'),
        _ => None,
    }
}

/// Normalizes Uzbek apostrophes / special whitespace and strips any glyph missing in Inter
/// so zero tofu (□) boxes ever appear in generated timetable images.
fn sanitize_for_font(engine: &mut FontEngine, input: &str) -> String {
    let charmap_opt = engine
        .supported_primary_id
        .and_then(|id| engine.font_system.get_font(id));

    let has_glyph = |ch: char| -> bool {
        match &charmap_opt {
            Some(font) => font.as_swash().charmap().map(ch) != 0,
            None => ch.is_ascii(),
        }
    };

    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if ch < ' ' {
            continue;
        }
        let mapped = match ch {
            '\u{00A0}' => ' ',
            // Normalize Uzbek modifier apostrophes / glottal stops to ASCII or supported quote
            '\u{02BB}' | '\u{02BC}' | '\u{02B9}' | '\u{00B4}' | '`' => '\'',
            '\u{2018}' | '\u{2019}' => {
                if has_glyph(ch) {
                    ch
                } else {
                    '\''
                }
            }
            '\u{201C}' | '\u{201D}' => {
                if has_glyph(ch) {
                    ch
                } else {
                    '"'
                }
            }
            '\u{2013}' | '\u{2014}' => {
                if has_glyph(ch) {
                    ch
                } else {
                    '-'
                }
            }
            '\u{2026}' => {
                if has_glyph('…') {
                    '…'
                } else {
                    out.push_str("...");
                    continue;
                }
            }
            other => other,
        };

        if mapped == ' ' || has_glyph(mapped) {
            out.push(mapped);
        } else if let Some(fb) = map_uzbek_cyrillic_fallback(mapped) {
            if has_glyph(fb) {
                out.push(fb);
            }
        }
    }
    out
}

#[derive(Clone, Copy)]
enum TextAnchor {
    Start,
    Middle,
    End,
}

#[derive(Clone, Copy)]
enum BaselineMode {
    Central,
    Auto,
}

fn skia_color(rgba: [u8; 4]) -> SkiaColor {
    SkiaColor::from_rgba8(rgba[0], rgba[1], rgba[2], rgba[3])
}

fn paint_solid(rgba: [u8; 4]) -> Paint<'static> {
    let mut p = Paint::default();
    p.set_color(skia_color(rgba));
    p.anti_alias = true;
    p
}

fn fill_rect(pixmap: &mut Pixmap, x: f32, y: f32, w: f32, h: f32, rgba: [u8; 4]) {
    if let Some(rect) = Rect::from_xywh(x, y, w, h) {
        pixmap.fill_rect(rect, &paint_solid(rgba), Transform::identity(), None);
    }
}

fn rounded_rect_path(x: f32, y: f32, w: f32, h: f32, r: f32) -> Option<tiny_skia::Path> {
    let r = r.min(w / 2.0).min(h / 2.0).max(0.0);
    let k = 0.552_284_8 * r;
    let mut pb = PathBuilder::new();
    pb.move_to(x + r, y);
    pb.line_to(x + w - r, y);
    pb.cubic_to(x + w - r + k, y, x + w, y + r - k, x + w, y + r);
    pb.line_to(x + w, y + h - r);
    pb.cubic_to(x + w, y + h - r + k, x + w - r + k, y + h, x + w - r, y + h);
    pb.line_to(x + r, y + h);
    pb.cubic_to(x + r - k, y + h, x, y + h - r + k, x, y + h - r);
    pb.line_to(x, y + r);
    pb.cubic_to(x, y + r - k, x + r - k, y, x + r, y);
    pb.close();
    pb.finish()
}

fn bottom_rounded_rect_path(x: f32, y: f32, w: f32, h: f32, r: f32) -> Option<tiny_skia::Path> {
    let r = r.min(w / 2.0).min(h).max(0.0);
    let k = 0.552_284_8 * r;
    let mut pb = PathBuilder::new();
    pb.move_to(x, y);
    pb.line_to(x + w, y);
    pb.line_to(x + w, y + h - r);
    pb.cubic_to(x + w, y + h - r + k, x + w - r + k, y + h, x + w - r, y + h);
    pb.line_to(x + r, y + h);
    pb.cubic_to(x + r - k, y + h, x, y + h - r + k, x, y + h - r);
    pb.close();
    pb.finish()
}

fn fill_rounded_rect(pixmap: &mut Pixmap, x: f32, y: f32, w: f32, h: f32, r: f32, rgba: [u8; 4]) {
    if let Some(path) = rounded_rect_path(x, y, w, h, r) {
        pixmap.fill_path(&path, &paint_solid(rgba), FillRule::Winding, Transform::identity(), None);
    }
}

fn stroke_rounded_rect(
    pixmap: &mut Pixmap,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    r: f32,
    rgba: [u8; 4],
    stroke_width: f32,
) {
    if let Some(path) = rounded_rect_path(x, y, w, h, r) {
        let mut stroke = Stroke::default();
        stroke.width = stroke_width;
        pixmap.stroke_path(&path, &paint_solid(rgba), &stroke, Transform::identity(), None);
    }
}

fn stroke_rect_border(pixmap: &mut Pixmap, x: f32, y: f32, w: f32, h: f32, rgba: [u8; 4], width: f32) {
    let mut pb = PathBuilder::new();
    pb.move_to(x, y);
    pb.line_to(x + w, y);
    pb.line_to(x + w, y + h);
    pb.line_to(x, y + h);
    pb.close();
    if let Some(path) = pb.finish() {
        let mut stroke = Stroke::default();
        stroke.width = width;
        pixmap.stroke_path(&path, &paint_solid(rgba), &stroke, Transform::identity(), None);
    }
}

fn fill_circle(pixmap: &mut Pixmap, cx: f32, cy: f32, r: f32, rgba: [u8; 4]) {
    if let Some(path) = PathBuilder::from_circle(cx, cy, r) {
        pixmap.fill_path(&path, &paint_solid(rgba), FillRule::Winding, Transform::identity(), None);
    }
}

fn draw_line(pixmap: &mut Pixmap, x1: f32, y1: f32, x2: f32, y2: f32, rgba: [u8; 4], width: f32) {
    let mut pb = PathBuilder::new();
    pb.move_to(x1, y1);
    pb.line_to(x2, y2);
    if let Some(path) = pb.finish() {
        let mut stroke = Stroke::default();
        stroke.width = width;
        stroke.line_cap = LineCap::Butt;
        pixmap.stroke_path(&path, &paint_solid(rgba), &stroke, Transform::identity(), None);
    }
}

#[inline]
fn blend_pixel_premul(dst: &mut [u8], sr: u8, sg: u8, sb: u8, sa: u8) {
    if sa == 0 {
        return;
    }
    if sa == 255 {
        dst[0] = sr;
        dst[1] = sg;
        dst[2] = sb;
        dst[3] = 255;
        return;
    }
    let a = sa as u32;
    let inv_a = 255 - a;
    let src_r = (sr as u32 * a + 127) / 255;
    let src_g = (sg as u32 * a + 127) / 255;
    let src_b = (sb as u32 * a + 127) / 255;

    dst[0] = (src_r + (dst[0] as u32 * inv_a + 127) / 255).min(255) as u8;
    dst[1] = (src_g + (dst[1] as u32 * inv_a + 127) / 255).min(255) as u8;
    dst[2] = (src_b + (dst[2] as u32 * inv_a + 127) / 255).min(255) as u8;
    dst[3] = (a + (dst[3] as u32 * inv_a + 127) / 255).min(255) as u8;
}

#[allow(clippy::too_many_arguments)]
fn draw_text(
    pixmap: &mut Pixmap,
    engine: &mut FontEngine,
    swash_cache: &mut SwashCache,
    text: &str,
    x: f32,
    y: f32,
    font_size: f32,
    weight_num: u16,
    rgba: [u8; 4],
    anchor: TextAnchor,
    baseline: BaselineMode,
) {
    let clean = sanitize_for_font(engine, text);
    if clean.is_empty() {
        return;
    }

    let weight = if weight_num >= 700 {
        Weight::BOLD
    } else if weight_num >= 600 {
        Weight::SEMIBOLD
    } else {
        Weight::NORMAL
    };

    let metrics = Metrics::new(font_size, font_size * 1.2);
    let mut buffer = TextBuffer::new(&mut engine.font_system, metrics);
    let mut buf = buffer.borrow_with(&mut engine.font_system);
    buf.set_size(None, None);
    let attrs = Attrs::new().family(Family::SansSerif).weight(weight);
    buf.set_text(&clean, attrs, Shaping::Advanced);
    buf.shape_until_scroll(true);

    let line_w = buf
        .layout_runs()
        .next()
        .map(|r| r.line_w)
        .unwrap_or(0.0);

    let draw_x = match anchor {
        TextAnchor::Start => x,
        TextAnchor::Middle => x - line_w / 2.0,
        TextAnchor::End => x - line_w,
    };

    let baseline_y = match baseline {
        BaselineMode::Central => y + font_size * 0.35,
        BaselineMode::Auto => y,
    };

    let pix_w = pixmap.width() as i32;
    let pix_h = pixmap.height() as i32;
    let base_x_i = draw_x.round() as i32;
    let base_y_i = baseline_y.round() as i32;

    // Collect glyph cache keys & physical offsets first so we can borrow swash_cache mutably
    let glyphs_to_draw: Vec<(cosmic_text::CacheKey, i32, i32)> = buffer
        .layout_runs()
        .next()
        .map(|run| {
            run.glyphs
                .iter()
                .map(|g| {
                    let phys = g.physical((0.0, 0.0), 1.0);
                    (phys.cache_key, phys.x, phys.y)
                })
                .collect()
        })
        .unwrap_or_default();

    let pixels = pixmap.data_mut();
    let stride = pix_w as usize * 4;

    for (cache_key, gx, gy) in glyphs_to_draw {
        if let Some(image) = swash_cache.get_image(&mut engine.font_system, cache_key) {
            let gw = image.placement.width as i32;
            let gh = image.placement.height as i32;
            let start_x = base_x_i + gx + image.placement.left;
            let start_y = base_y_i + gy - image.placement.top;

            match image.content {
                cosmic_text::SwashContent::Mask => {
                    for off_y in 0..gh {
                        let py = start_y + off_y;
                        if py < 0 || py >= pix_h {
                            continue;
                        }
                        let row_off = py as usize * stride;
                        let mask_row = (off_y * gw) as usize;
                        for off_x in 0..gw {
                            let px = start_x + off_x;
                            if px < 0 || px >= pix_w {
                                continue;
                            }
                            let m = image.data[mask_row + off_x as usize];
                            if m == 0 {
                                continue;
                            }
                            let eff_a = ((m as u32 * rgba[3] as u32 + 127) / 255) as u8;
                            let idx = row_off + px as usize * 4;
                            blend_pixel_premul(
                                &mut pixels[idx..idx + 4],
                                rgba[0],
                                rgba[1],
                                rgba[2],
                                eff_a,
                            );
                        }
                    }
                }
                cosmic_text::SwashContent::Color => {
                    for off_y in 0..gh {
                        let py = start_y + off_y;
                        if py < 0 || py >= pix_h {
                            continue;
                        }
                        let row_off = py as usize * stride;
                        let img_row = (off_y * gw * 4) as usize;
                        for off_x in 0..gw {
                            let px = start_x + off_x;
                            if px < 0 || px >= pix_w {
                                continue;
                            }
                            let src_idx = img_row + off_x as usize * 4;
                            let idx = row_off + px as usize * 4;
                            blend_pixel_premul(
                                &mut pixels[idx..idx + 4],
                                image.data[src_idx],
                                image.data[src_idx + 1],
                                image.data[src_idx + 2],
                                image.data[src_idx + 3],
                            );
                        }
                    }
                }
                cosmic_text::SwashContent::SubpixelMask => {}
            }
        }
    }
}

fn parse_schedule_grid(schedule_json: &str) -> Result<[Vec<Vec<RenderLesson>>; 6], String> {
    let val: Value = serde_json::from_str(schedule_json)
        .map_err(|e| format!("Invalid schedule JSON for render: {e}"))?;
    let mut grid: [Vec<Vec<RenderLesson>>; 6] = std::array::from_fn(|_| vec![Vec::new(); 9]);

    let Some(obj) = val.as_object() else {
        return Ok(grid);
    };

    for d in 0usize..6usize {
        let Some(day_val) = obj.get(&d.to_string()).and_then(|v| v.as_object()) else {
            continue;
        };
        for p in 1usize..=8usize {
            let Some(arr) = day_val.get(&p.to_string()).and_then(|v| v.as_array()) else {
                continue;
            };
            for item in arr {
                let Some(lobj) = item.as_object() else {
                    continue;
                };
                let subject = lobj
                    .get("subject")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let teacher = lobj
                    .get("teacher")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let room = lobj
                    .get("room")
                    .or_else(|| lobj.get("classroom"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let weight = lobj
                    .get("weight")
                    .and_then(|v| v.as_i64())
                    .map(|w| w as i32)
                    .unwrap_or(1);
                grid[d][p].push(RenderLesson {
                    subject,
                    teacher,
                    room,
                    weight,
                });
            }
        }
    }

    Ok(grid)
}

fn resolve_card_colors(
    lesson: &RenderLesson,
    subject_cluster_map: &std::collections::HashMap<String, usize>,
    theme: &ThemeConfig,
) -> (CardColorSet, LessonType, String) {
    let raw = lesson.subject.trim().to_string();
    let ltype = get_lesson_type(&raw);
    let cluster_idx = subject_cluster_map
        .get(&raw.to_lowercase())
        .copied()
        .unwrap_or(0);
    let pal = &theme.palettes[cluster_idx % theme.palettes.len()];

    let color_set = match ltype {
        LessonType::Lab => pal.lab,
        LessonType::Practice => pal.practice,
        LessonType::Seminar => pal.seminar,
        _ => pal.lecture,
    };

    (color_set, ltype, raw)
}

#[allow(clippy::too_many_arguments)]
fn draw_card(
    pixmap: &mut Pixmap,
    engine: &mut FontEngine,
    swash_cache: &mut SwashCache,
    lesson: &RenderLesson,
    base_x: f32,
    base_y: f32,
    span: usize,
    cell_w: f32,
    color_set: &CardColorSet,
    ltype: LessonType,
    raw_subject: &str,
) {
    let card_w = cell_w * span as f32 - MARGIN * 2.0;
    let card_h = CELL_H - MARGIN * 2.0;
    let card_x = base_x + MARGIN;
    let card_y = base_y + MARGIN;

    let clean_subj = clean_subject_title(&lesson.subject);
    let (subj_lines, f_size) = wrap_subject_text(&clean_subj, card_w);

    let raw_room = if lesson.room.trim().is_empty() {
        "?"
    } else {
        lesson.room.trim()
    };
    let (room_label, room_font_size) = format_room_banner(raw_room, card_w);
    let banner_h = 46.0f32;
    let banner_y = card_y + card_h - banner_h;

    let tag_label = get_lesson_badge(ltype, raw_subject);
    let is_long_tag = tag_label.chars().count() > 8;
    let tag_font_size = if is_long_tag { 15.0 } else { 17.0 };
    let tag_pad_x = 17.0f32;
    let est_text_w = if is_long_tag {
        tag_label.chars().count() as f32 * 9.5
    } else {
        tag_label.chars().count() as f32 * 11.5
    };
    let min_tag_w: f32 = if is_long_tag { 146.0 } else { 117.0 };
    let tag_w = min_tag_w.max((est_text_w + tag_pad_x * 2.0).round());
    let tag_h = 31.0f32;

    // 1. Card base fill & border
    fill_rounded_rect(pixmap, card_x, card_y, card_w, card_h, 14.0, color_set.bg);
    stroke_rounded_rect(pixmap, card_x, card_y, card_w, card_h, 14.0, color_set.border, 1.8);

    // 2. Format badge pill
    fill_rounded_rect(pixmap, card_x + 13.0, card_y + 10.0, tag_w, tag_h, 9.0, color_set.tag_bg);
    draw_text(
        pixmap,
        engine,
        swash_cache,
        &tag_label,
        card_x + 13.0 + tag_w / 2.0,
        card_y + 10.0 + tag_h / 2.0 + 1.0,
        tag_font_size,
        900,
        color_set.tag_text,
        TextAnchor::Middle,
        BaselineMode::Central,
    );

    // 3. Teacher name(s)
    let teachers = parse_teachers(&lesson.teacher);
    let max_teacher_w = card_w - 13.0 - tag_w - 16.0 - 13.0;
    let mut top_zone_y = card_y + 10.0 + tag_h;

    if teachers.len() == 1 {
        let mut t_str = teachers[0].clone();
        let mut t_size = 21.0f32;
        while t_size > 14.0 && (t_str.chars().count() as f32 * t_size * 0.58) > max_teacher_w {
            t_size -= 1.0;
        }
        if (t_str.chars().count() as f32 * t_size * 0.58) > max_teacher_w {
            let max_chars = (max_teacher_w / (t_size * 0.58)).floor().max(4.0) as usize;
            t_str = format!("{}…", t_str.chars().take(max_chars.saturating_sub(1)).collect::<String>());
        }
        let t_y = card_y + 10.0 + tag_h / 2.0 + 1.0;
        draw_text(
            pixmap,
            engine,
            swash_cache,
            &t_str,
            card_x + card_w - 13.0,
            t_y,
            t_size,
            800,
            color_set.accent,
            TextAnchor::End,
            BaselineMode::Central,
        );
    } else if teachers.len() >= 2 {
        let single_line = teachers.join(", ");
        if (single_line.chars().count() as f32 * 17.0 * 0.58) <= max_teacher_w {
            let t_y = card_y + 10.0 + tag_h / 2.0 + 1.0;
            draw_text(
                pixmap,
                engine,
                swash_cache,
                &single_line,
                card_x + card_w - 13.0,
                t_y,
                17.0,
                800,
                color_set.accent,
                TextAnchor::End,
                BaselineMode::Central,
            );
        } else {
            let mut t1 = teachers[0].clone();
            let mut t2 = teachers[1..].join(", ");
            let mut fs1 = 16.0f32;
            let mut fs2 = 16.0f32;
            while fs1 > 11.0 && (t1.chars().count() as f32 * fs1 * 0.58) > max_teacher_w {
                fs1 -= 1.0;
            }
            while fs2 > 11.0 && (t2.chars().count() as f32 * fs2 * 0.58) > max_teacher_w {
                fs2 -= 1.0;
            }
            if (t1.chars().count() as f32 * fs1 * 0.58) > max_teacher_w {
                let mc = (max_teacher_w / (fs1 * 0.58)).floor().max(3.0) as usize;
                t1 = format!("{}…", t1.chars().take(mc.saturating_sub(1)).collect::<String>());
            }
            if (t2.chars().count() as f32 * fs2 * 0.58) > max_teacher_w {
                let mc = (max_teacher_w / (fs2 * 0.58)).floor().max(3.0) as usize;
                t2 = format!("{}…", t2.chars().take(mc.saturating_sub(1)).collect::<String>());
            }
            top_zone_y = card_y + 44.0;
            draw_text(
                pixmap,
                engine,
                swash_cache,
                &t1,
                card_x + card_w - 13.0,
                card_y + 16.0,
                fs1,
                800,
                color_set.accent,
                TextAnchor::End,
                BaselineMode::Central,
            );
            draw_text(
                pixmap,
                engine,
                swash_cache,
                &t2,
                card_x + card_w - 13.0,
                card_y + 35.0,
                fs2,
                800,
                color_set.accent,
                TextAnchor::End,
                BaselineMode::Central,
            );
        }
    }

    // 4. Subject lines with dynamic height guard
    let available_h = banner_y - top_zone_y - 9.0;
    let mut effective_f_size = f_size;
    let mut line_height = (effective_f_size * 1.18).round();
    let mut safe_lines = subj_lines;

    while (safe_lines.len() as f32 * line_height) > available_h - 5.0 && effective_f_size > 16.0 {
        effective_f_size -= 1.0;
        line_height = (effective_f_size * 1.18).round();
    }

    while (safe_lines.len() as f32 * line_height) > available_h - 5.0 && safe_lines.len() > 1 {
        safe_lines.pop();
        if let Some(last) = safe_lines.last_mut() {
            let trimmed = trim_trailing_punct(last).to_string();
            *last = format!("{trimmed}…");
        }
    }

    let total_text_h = safe_lines.len() as f32 * line_height;
    let text_start_y =
        (top_zone_y + (available_h - total_text_h).max(0.0) / 2.0 + effective_f_size * 0.85).round();

    for (idx, line) in safe_lines.iter().enumerate() {
        draw_text(
            pixmap,
            engine,
            swash_cache,
            line,
            card_x + 16.0,
            text_start_y + idx as f32 * line_height,
            effective_f_size,
            900,
            color_set.subj_text,
            TextAnchor::Start,
            BaselineMode::Auto,
        );
    }

    // 5. Full-width bottom room banner
    if let Some(banner_path) = bottom_rounded_rect_path(card_x, banner_y, card_w, banner_h, 14.0) {
        pixmap.fill_path(
            &banner_path,
            &paint_solid(color_set.room_bg),
            FillRule::Winding,
            Transform::identity(),
            None,
        );
    }
    draw_text(
        pixmap,
        engine,
        swash_cache,
        &room_label,
        card_x + card_w / 2.0,
        banner_y + banner_h / 2.0 + 1.0,
        room_font_size,
        900,
        color_set.room_text,
        TextAnchor::Middle,
        BaselineMode::Central,
    );
}

pub fn render_schedule_to_png(
    class_name: &str,
    schedule_json: &str,
    theme_name: &str,
) -> Result<Vec<u8>, String> {
    let theme = resolve_theme(theme_name);
    let grid = parse_schedule_grid(schedule_json)?;

    let mut max_period = 0usize;
    let mut active_days: Vec<usize> = Vec::new();
    for d in 0usize..6usize {
        let mut day_has_lesson = false;
        for p in 1usize..=8usize {
            if !grid[d][p].is_empty() {
                max_period = max_period.max(p);
                day_has_lesson = true;
            }
        }
        if day_has_lesson {
            active_days.push(d);
        }
    }
    if max_period == 0 {
        max_period = 6;
    }
    if active_days.is_empty() {
        return Err("Jadval bo'sh".to_string());
    }

    let num_rows = active_days.len();
    let content_w = (1770.0f32).max(max_period as f32 * TARGET_MIN_CELL_W);
    let cell_w = content_w / max_period as f32;
    let img_w = (DAY_W + content_w).round() as u32;
    let grid_y = TITLE_H + HDR_H;
    let img_h = (grid_y + num_rows as f32 * CELL_H + 26.0).round() as u32;

    let mut pixmap = Pixmap::new(img_w, img_h)
        .ok_or_else(|| format!("Failed to allocate pixmap {img_w}x{img_h}"))?;
    pixmap.fill(skia_color(theme.canvas_bg));

    let subject_cluster_map = cluster_subjects(&grid);

    // Zebra column stripes
    for i in 0..max_period {
        let bx = DAY_W + i as f32 * cell_w;
        let bg = if i % 2 == 0 { theme.col_bg1 } else { theme.col_bg2 };
        fill_rect(&mut pixmap, bx, TITLE_H, cell_w, HDR_H + num_rows as f32 * CELL_H, bg);
    }

    // Left day column background
    let day_col_bg = if theme.is_light {
        [255, 255, 255, 255]
    } else {
        [11, 15, 25, 255]
    };
    fill_rect(&mut pixmap, 0.0, TITLE_H, DAY_W, HDR_H + num_rows as f32 * CELL_H, day_col_bg);

    // Title bar & left accent stripe
    fill_rect(&mut pixmap, 0.0, 0.0, img_w as f32, TITLE_H, theme.title_bar_bg);
    fill_rect(&mut pixmap, 0.0, 0.0, 9.0, TITLE_H, theme.title_accent_bar);

    let mut engine = get_font_engine()
        .lock()
        .map_err(|e| format!("Font engine mutex poisoned: {e}"))?;
    // Per-render SwashCache so glyph bitmap allocations drop immediately after rendering
    let mut swash_cache = SwashCache::new();

    // Title text
    draw_text(
        &mut pixmap,
        &mut engine,
        &mut swash_cache,
        class_name,
        img_w as f32 / 2.0,
        TITLE_H / 2.0,
        68.0,
        900,
        theme.title_text_color,
        TextAnchor::Middle,
        BaselineMode::Central,
    );

    // Header periods
    for i in 0..max_period {
        let bx = DAY_W + i as f32 * cell_w;
        let mid_x = bx + cell_w / 2.0;

        if i > 0 {
            draw_line(&mut pixmap, bx, TITLE_H, bx, grid_y, theme.border_divider, 1.5);
        }

        let cy = TITLE_H + 46.0;
        fill_circle(&mut pixmap, mid_x, cy, 29.0, theme.badge_bg);
        let p_str = (i + 1).to_string();
        draw_text(
            &mut pixmap,
            &mut engine,
            &mut swash_cache,
            &p_str,
            mid_x,
            cy + 1.0,
            34.0,
            900,
            theme.badge_text,
            TextAnchor::Middle,
            BaselineMode::Central,
        );

        if let Some(time_label) = TIMES.get(i) {
            draw_text(
                &mut pixmap,
                &mut engine,
                &mut swash_cache,
                time_label,
                mid_x,
                TITLE_H + HDR_H - 17.0,
                25.0,
                700,
                theme.time_color,
                TextAnchor::Middle,
                BaselineMode::Auto,
            );
        }
    }

    // Day labels & horizontal dividers
    for (row_idx, &day_idx) in active_days.iter().enumerate() {
        let by = grid_y + row_idx as f32 * CELL_H;
        let mid_y = by + CELL_H / 2.0;

        if row_idx > 0 {
            draw_line(&mut pixmap, 0.0, by, img_w as f32, by, theme.border_divider, 1.5);
        }

        fill_circle(&mut pixmap, 24.0, mid_y, 9.0, DAY_DOT_COLORS[day_idx]);
        draw_text(
            &mut pixmap,
            &mut engine,
            &mut swash_cache,
            DAY_NAMES[day_idx],
            DAY_W / 2.0 + 10.0,
            mid_y,
            38.0,
            900,
            theme.day_text_color,
            TextAnchor::Middle,
            BaselineMode::Central,
        );
    }

    // Grid main axis lines
    draw_line(&mut pixmap, DAY_W, TITLE_H, DAY_W, img_h as f32, theme.border_divider, 2.0);
    draw_line(&mut pixmap, 0.0, grid_y, img_w as f32, grid_y, theme.border_divider, 2.0);

    // Cards layout
    for (row_idx, &day_idx) in active_days.iter().enumerate() {
        let base_y = grid_y + row_idx as f32 * CELL_H;
        let mut p_num = 1usize;

        while p_num <= max_period {
            let lessons = &grid[day_idx][p_num];
            if lessons.is_empty() {
                p_num += 1;
                continue;
            }

            let lesson = &lessons[0];
            let subj_lower = lesson.subject.to_lowercase();
            let mut span = if lesson.weight > 1 {
                lesson.weight as usize
            } else {
                1
            };

            if subj_lower.contains("jismoniy madaniyat") || subj_lower.contains("jismoniy tarbiya") {
                span = 2;
            }

            if span == 1 {
                while p_num + span <= max_period {
                    let nxt = &grid[day_idx][p_num + span];
                    if let Some(first_nxt) = nxt.first() {
                        if first_nxt.subject == lesson.subject
                            && first_nxt.teacher == lesson.teacher
                            && first_nxt.room == lesson.room
                        {
                            span += 1;
                            continue;
                        }
                    }
                    break;
                }
            }

            if p_num + span - 1 > max_period {
                span = max_period - p_num + 1;
            }

            let base_x = DAY_W + (p_num - 1) as f32 * cell_w;
            let (color_set, ltype, raw_subj) =
                resolve_card_colors(lesson, &subject_cluster_map, theme);

            let combined = if lessons.len() > 1 {
                let mut subjects = Vec::new();
                let mut rooms = Vec::new();
                let mut teachers = Vec::new();
                let mut seen_s = HashSet::new();
                let mut seen_r = HashSet::new();
                let mut seen_t = HashSet::new();

                for l in lessons {
                    if !l.subject.is_empty() && seen_s.insert(l.subject.clone()) {
                        subjects.push(l.subject.clone());
                    }
                    if !l.room.is_empty() && seen_r.insert(l.room.clone()) {
                        rooms.push(l.room.clone());
                    }
                    if !l.teacher.is_empty() && seen_t.insert(l.teacher.clone()) {
                        teachers.push(l.teacher.clone());
                    }
                }

                RenderLesson {
                    subject: if subjects.is_empty() {
                        lesson.subject.clone()
                    } else {
                        subjects.join(" / ")
                    },
                    room: if rooms.is_empty() {
                        lesson.room.clone()
                    } else {
                        rooms.join(", ")
                    },
                    teacher: if teachers.is_empty() {
                        lesson.teacher.clone()
                    } else {
                        teachers.join(", ")
                    },
                    weight: lesson.weight,
                }
            } else {
                lesson.clone()
            };

            draw_card(
                &mut pixmap,
                &mut engine,
                &mut swash_cache,
                &combined,
                base_x,
                base_y,
                span,
                cell_w,
                &color_set,
                ltype,
                &raw_subj,
            );

            p_num += span;
        }
    }

    // Periodically rebuild FontSystem from static font slices every 50 renders to bound internal caches
    let next_count = engine.render_count.saturating_add(1);
    if next_count % 50 == 0 {
        let mut fresh = create_font_engine();
        fresh.render_count = next_count;
        *engine = fresh;
    } else {
        engine.render_count = next_count;
    }

    drop(engine);

    // Outer border
    stroke_rect_border(&mut pixmap, 0.0, 0.0, img_w as f32, img_h as f32, theme.border_divider, 3.0);

    // Convert premultiplied RGBA -> straight RGBA before PNG encoding
    let data = pixmap.data_mut();
    for px in data.chunks_exact_mut(4) {
        let a = px[3];
        if a > 0 && a < 255 {
            let af = a as u32;
            px[0] = ((px[0] as u32 * 255 + af / 2) / af).min(255) as u8;
            px[1] = ((px[1] as u32 * 255 + af / 2) / af).min(255) as u8;
            px[2] = ((px[2] as u32 * 255 + af / 2) / af).min(255) as u8;
        }
    }

    let mut png_bytes = Vec::with_capacity((img_w * img_h / 8) as usize);
    {
        let mut encoder = png::Encoder::new(&mut png_bytes, img_w, img_h);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("PNG header write failed: {e}"))?;
        writer
            .write_image_data(pixmap.data())
            .map_err(|e| format!("PNG data write failed: {e}"))?;
    }

    Ok(png_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_uzbek_cyrillic_fallback_no_drop() {
        // Direct fallback mapping check
        assert_eq!(map_uzbek_cyrillic_fallback('Қ'), Some('К'));
        assert_eq!(map_uzbek_cyrillic_fallback('қ'), Some('к'));
        assert_eq!(map_uzbek_cyrillic_fallback('Ғ'), Some('Г'));
        assert_eq!(map_uzbek_cyrillic_fallback('ғ'), Some('г'));
        assert_eq!(map_uzbek_cyrillic_fallback('Ҳ'), Some('Х'));
        assert_eq!(map_uzbek_cyrillic_fallback('ҳ'), Some('х'));
        assert_eq!(map_uzbek_cyrillic_fallback('Ў'), Some('У'));
        assert_eq!(map_uzbek_cyrillic_fallback('ў'), Some('у'));

        // Embedded Inter-Regular.otf preserves all Uzbek Cyrillic letters without dropping them
        if let Ok(mut engine) = get_font_engine().lock() {
            let sanitized = sanitize_for_font(&mut engine, "Қўқон Ғафур Ҳамид Ўзбекистон 🔥");
            assert_eq!(sanitized, "Қўқон Ғафур Ҳамид Ўзбекистон ");
        } else {
            panic!("font engine lock failed");
        }
    }

    #[test]
    fn test_shape_run_cache_trim_every_50_renders() {
        let schedule_json = r#"{"0":{"1":[{"subject":"Matematika","room":"101","teacher":"Aliyev","weight":1}]}}"#;
        if let Ok(mut engine) = get_font_engine().lock() {
            engine.render_count = 49;
        }
        let png = render_schedule_to_png("TEST-TRIM", schedule_json, "dark").expect("render ok");
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        let count = get_font_engine().lock().expect("lock").render_count;
        assert_eq!(count, 50);
    }
}
