//! SyncTeX — the source <-> PDF correspondence.
//!
//! pdfTeX records, for every box it ships out, which input file and line
//! produced it and where it landed on the page. This module answers the two
//! questions a UI needs:
//!
//!   forward  — the cursor is at main.tex:42, where is that on the page?
//!   inverse  — the reader clicked page 3 at (210, 88), which line wrote it?
//!
//! The engine is asked for the uncompressed form (`-synctex=-1`). The gzipped
//! default would need a decompression step in the desktop, browser and Worker
//! builds alike, for files that are a few hundred kilobytes at most and are
//! only ever read locally.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Scaled points per PDF big point: 65536 sp/TeX-pt x (72.27/72) TeX-pt/bp.
///
/// Every viewer that consumes SyncTeX uses this constant. Getting it wrong
/// puts the highlight roughly 0.4% out, which is invisible on page 1 and
/// badly wrong by page 20.
const SP_PER_PDF_POINT: f64 = 65781.76;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncTexRecord {
    /// 1-based PDF page.
    pub page: u32,
    /// Input file tag, resolved against `inputs`.
    pub tag: i32,
    /// 1-based source line.
    pub line: i64,
    /// Horizontal position in PDF points from the page's left edge.
    pub x: f64,
    /// Vertical position in PDF points from the page's top edge.
    pub y: f64,
    /// Box width in PDF points. Zero for point records.
    pub width: f64,
    /// Height above the baseline, in PDF points.
    pub height: f64,
    /// Depth below the baseline, in PDF points.
    pub depth: f64,
}

#[derive(Debug, Clone, Default)]
pub struct SyncTexData {
    /// Input file tag to the path as the engine saw it.
    pub inputs: HashMap<i32, String>,
    pub records: Vec<SyncTexRecord>,
    /// Highest page number seen.
    pub page_count: u32,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ForwardResult {
    pub page: u32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InverseResult {
    /// Path exactly as it appeared in the SyncTeX `Input:` record.
    pub file: String,
    pub line: i64,
}

/// Box records carry a full geometry; point records carry only a position.
fn is_box(kind: char) -> bool {
    matches!(kind, '(' | '[' | 'v' | 'h')
}

fn is_point(kind: char) -> bool {
    matches!(kind, 'x' | 'k' | 'g' | '$' | ',')
}

/// Converts a raw scaled-point value into PDF points.
fn to_points(sp: f64) -> f64 {
    sp / SP_PER_PDF_POINT
}

/// Parses a record payload: `tag,line[,column]:left,top[:width,height[,depth]]`.
///
/// The column field appears in newer engines and is unused here — TeX only
/// ever records it as 0 or -1.
fn parse_payload(payload: &str, boxed: bool) -> Option<(i32, i64, f64, f64, f64, f64, f64)> {
    let mut groups = payload.split(':');

    let mut ids = groups.next()?.split(',');
    let tag: i32 = ids.next()?.trim().parse().ok()?;
    let line: i64 = ids.next()?.trim().parse().ok()?;
    if line <= 0 {
        return None;
    }

    let mut pos = groups.next()?.split(',');
    let x: f64 = pos.next()?.trim().parse().ok()?;
    let y: f64 = pos.next()?.trim().parse().ok()?;

    let (mut width, mut height, mut depth) = (0.0, 0.0, 0.0);
    if boxed {
        if let Some(extent) = groups.next() {
            let mut dims = extent.split(',');
            width = dims.next().and_then(|v| v.trim().parse().ok()).unwrap_or(0.0);
            height = dims.next().and_then(|v| v.trim().parse().ok()).unwrap_or(0.0);
            depth = dims.next().and_then(|v| v.trim().parse().ok()).unwrap_or(0.0);
        }
    }

    Some((tag, line, x, y, width, height, depth))
}

/// Parses the text of an uncompressed `.synctex` file.
///
/// Unknown record types are skipped rather than treated as errors: engines add
/// new ones, and a file we only partly understand still answers most queries
/// correctly.
pub fn parse_synctex(text: &str) -> SyncTexData {
    let mut data = SyncTexData::default();
    let mut page: u32 = 0;
    let mut in_content = false;

    for raw_line in text.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }

        if !in_content {
            if let Some(rest) = line.strip_prefix("Input:") {
                // The path may itself contain colons on Windows, so only the
                // first separator is significant.
                if let Some(sep) = rest.find(':') {
                    if let Ok(tag) = rest[..sep].parse::<i32>() {
                        data.inputs.insert(tag, rest[sep + 1..].trim().to_string());
                    }
                }
            } else if line == "Content:" {
                in_content = true;
            }
            continue;
        }

        let kind = match line.chars().next() {
            Some(c) => c,
            None => continue,
        };

        if kind == '{' {
            if let Ok(n) = line[1..].trim().parse::<u32>() {
                page = n;
                data.page_count = data.page_count.max(n);
            }
            continue;
        }
        if kind == '}' {
            page = 0;
            continue;
        }
        if line.starts_with("Postamble") {
            break;
        }

        let boxed = is_box(kind);
        if (!boxed && !is_point(kind)) || page == 0 {
            continue;
        }

        if let Some((tag, source_line, x, y, w, h, d)) = parse_payload(&line[1..], boxed) {
            data.records.push(SyncTexRecord {
                page,
                tag,
                line: source_line,
                x: to_points(x),
                y: to_points(y),
                width: to_points(w),
                height: to_points(h),
                depth: to_points(d),
            });
        }
    }

    data
}

/// Compares two paths by trailing filename, since the engine records absolute
/// paths and the editor knows only `main.tex`.
fn same_file(record_path: &str, wanted: &str) -> bool {
    let norm = |p: &str| {
        p.replace('\\', "/")
            .trim_start_matches("./")
            .to_lowercase()
    };
    let a = norm(record_path);
    let b = norm(wanted);
    a == b || a.ends_with(&format!("/{}", b)) || b.ends_with(&format!("/{}", a))
}

/// The tags that correspond to `file`.
fn tags_for(data: &SyncTexData, file: &str) -> Vec<i32> {
    data.inputs
        .iter()
        .filter(|(_, path)| same_file(path, file))
        .map(|(tag, _)| *tag)
        .collect()
}

/// Forward search: where on the page did `file:line` end up?
///
/// A source line usually produces several boxes. The one chosen is the widest
/// on the earliest page, which in practice is the body text of the line rather
/// than a stray kern — highlighting a zero-width kern reads as a bug.
///
/// When the exact line produced no output (a blank line, a comment, a line in
/// the preamble) the nearest following line that did is used, so asking from
/// anywhere in a paragraph still lands sensibly.
pub fn forward_search(data: &SyncTexData, file: &str, line: i64) -> Option<ForwardResult> {
    let tags = tags_for(data, file);
    if tags.is_empty() {
        return None;
    }

    let in_file: Vec<&SyncTexRecord> = data
        .records
        .iter()
        .filter(|r| tags.contains(&r.tag))
        .collect();
    if in_file.is_empty() {
        return None;
    }

    let target = if in_file.iter().any(|r| r.line == line) {
        line
    } else {
        // Nearest line at or after the cursor; failing that, nearest before.
        match in_file.iter().filter(|r| r.line >= line).map(|r| r.line).min() {
            Some(n) => n,
            None => in_file.iter().filter(|r| r.line <= line).map(|r| r.line).max()?,
        }
    };

    let best = in_file
        .iter()
        .filter(|r| r.line == target)
        .copied()
        .reduce(|a, b| {
            if b.page < a.page || (b.page == a.page && b.width > a.width) {
                b
            } else {
                a
            }
        })?;

    // Point records have no extent; give them a line-height box so the
    // highlight is visible rather than a zero-area rectangle.
    let height = if best.height + best.depth > 0.0 {
        best.height + best.depth
    } else {
        12.0
    };

    Some(ForwardResult {
        page: best.page,
        x: best.x,
        y: best.y - best.height,
        width: if best.width > 0.0 { best.width } else { 120.0 },
        height,
    })
}

/// Inverse search: which source line produced the point (`x`, `y`) on `page`?
///
/// Distance is measured to the record's box rather than its origin, so a click
/// anywhere inside a line of text resolves to that line instead of to whichever
/// baseline origin happens to be nearest.
pub fn inverse_search(data: &SyncTexData, page: u32, x: f64, y: f64) -> Option<InverseResult> {
    let mut best: Option<&SyncTexRecord> = None;
    let mut best_distance = f64::INFINITY;

    for record in data.records.iter().filter(|r| r.page == page) {
        let top = record.y - record.height;
        let bottom = record.y + record.depth;
        let left = record.x;
        let right = record.x + record.width;

        let dx = if x < left {
            left - x
        } else if x > right {
            x - right
        } else {
            0.0
        };
        let dy = if y < top {
            top - y
        } else if y > bottom {
            y - bottom
        } else {
            0.0
        };

        // Vertical error matters more: the line above is a worse answer than
        // a word further along the same line.
        let distance = dx * dx + (dy * 4.0) * (dy * 4.0);
        if distance < best_distance {
            best_distance = distance;
            best = Some(record);
        }
    }

    let record = best?;
    let file = data.inputs.get(&record.tag)?;
    Some(InverseResult {
        file: file.clone(),
        line: record.line,
    })
}

/// The basename of a SyncTeX input path, for matching back to an editor tab.
pub fn basename(path: &str) -> &str {
    let cut = path.rfind(['/', '\\']).map_or(0, |i| i + 1);
    &path[cut..]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A coordinate in scaled points, from a value in PDF points.
    fn sp(points: f64) -> i64 {
        (points * SP_PER_PDF_POINT).round() as i64
    }

    /// A minimal but structurally faithful SyncTeX file: two input files, two
    /// sheets, and boxes at known positions.
    fn sample() -> String {
        format!(
            "SyncTeX Version:1\n\
             Input:1:/tmp/project/main.tex\n\
             Input:2:/tmp/project/chapter2.tex\n\
             Output:pdf\n\
             Magnification:1000\n\
             Unit:1\n\
             X Offset:0\n\
             Y Offset:0\n\
             Content:\n\
             {{1\n\
             [1,10:{},{}:{},{},{}\n\
             (1,10:{},{}:{},{},{}\n\
             x1,10:{},{}\n\
             )\n\
             (1,12:{},{}:{},{},{}\n\
             )\n\
             (2,5:{},{}:{},{},{}\n\
             )\n\
             ]\n\
             }}\n\
             {{2\n\
             (1,40:{},{}:{},{},{}\n\
             )\n\
             }}\n\
             Postamble:\n\
             Count:6\n",
            sp(72.0), sp(100.0), sp(450.0), sp(12.0), sp(3.0),
            sp(72.0), sp(100.0), sp(200.0), sp(10.0), sp(2.0),
            sp(90.0), sp(100.0),
            sp(72.0), sp(140.0), sp(300.0), sp(10.0), sp(2.0),
            sp(72.0), sp(200.0), sp(250.0), sp(10.0), sp(2.0),
            sp(72.0), sp(90.0), sp(400.0), sp(10.0), sp(2.0),
        )
    }

    // ---- parsing -------------------------------------------------------

    #[test]
    fn reads_the_input_file_table() {
        let data = parse_synctex(&sample());
        assert_eq!(data.inputs.get(&1).unwrap(), "/tmp/project/main.tex");
        assert_eq!(data.inputs.get(&2).unwrap(), "/tmp/project/chapter2.tex");
    }

    #[test]
    fn counts_the_pages_it_saw() {
        assert_eq!(parse_synctex(&sample()).page_count, 2);
    }

    #[test]
    fn converts_scaled_points_to_pdf_points() {
        let data = parse_synctex(&sample());
        let record = data.records.iter().find(|r| r.line == 12).unwrap();
        assert!((record.x - 72.0).abs() < 0.01);
        assert!((record.y - 140.0).abs() < 0.01);
        assert!((record.width - 300.0).abs() < 0.01);
    }

    #[test]
    fn attributes_records_to_the_page_they_appear_under() {
        let data = parse_synctex(&sample());
        assert_eq!(data.records.iter().find(|r| r.line == 40).unwrap().page, 2);
        assert_eq!(data.records.iter().find(|r| r.line == 12).unwrap().page, 1);
    }

    #[test]
    fn gives_point_records_no_extent() {
        let data = parse_synctex(&sample());
        let point = data.records.iter().find(|r| r.x > 89.0 && r.x < 91.0).unwrap();
        assert_eq!(point.width, 0.0);
        assert_eq!(point.height, 0.0);
    }

    #[test]
    fn ignores_the_preamble_before_content() {
        // "Magnification:1000" carries digits and a colon but is not a record.
        let data = parse_synctex(&sample());
        assert!(data.records.iter().all(|r| r.line > 0));
    }

    #[test]
    fn handles_an_empty_or_truncated_file() {
        assert!(parse_synctex("").records.is_empty());
        assert!(parse_synctex("SyncTeX Version:1\nContent:\n{1\n").records.is_empty());
    }

    #[test]
    fn keeps_a_windows_path_containing_a_colon_intact() {
        let data = parse_synctex("Input:1:C:\\Users\\a\\main.tex\nContent:\n");
        assert_eq!(data.inputs.get(&1).unwrap(), "C:\\Users\\a\\main.tex");
    }

    // ---- forward search ------------------------------------------------

    #[test]
    fn finds_the_position_of_a_line_in_the_root_file() {
        let hit = forward_search(&parse_synctex(&sample()), "main.tex", 12).unwrap();
        assert_eq!(hit.page, 1);
        assert!((hit.x - 72.0).abs() < 0.01);
        assert!((hit.width - 300.0).abs() < 0.01);
    }

    #[test]
    fn matches_by_basename_against_the_absolute_path() {
        let hit = forward_search(&parse_synctex(&sample()), "chapter2.tex", 5).unwrap();
        assert_eq!(hit.page, 1);
    }

    #[test]
    fn prefers_the_widest_box_on_a_line_over_a_stray_kern() {
        // Line 10 produced a vbox (450pt), an hbox (200pt) and a point record.
        // Highlighting the zero-width point would read as a bug.
        let hit = forward_search(&parse_synctex(&sample()), "main.tex", 10).unwrap();
        assert!((hit.width - 450.0).abs() < 0.01);
    }

    #[test]
    fn positions_the_box_top_left_above_the_baseline() {
        let hit = forward_search(&parse_synctex(&sample()), "main.tex", 12).unwrap();
        // Baseline at y=140 with height 10 means the box starts at 130.
        assert!((hit.y - 130.0).abs() < 0.01);
        assert!((hit.height - 12.0).abs() < 0.01);
    }

    #[test]
    fn falls_forward_to_the_next_line_that_produced_output() {
        // Line 11 is blank; the answer should be line 12's box.
        let hit = forward_search(&parse_synctex(&sample()), "main.tex", 11).unwrap();
        assert!((hit.y - 130.0).abs() < 0.01);
    }

    #[test]
    fn falls_back_to_an_earlier_line_when_nothing_follows() {
        let hit = forward_search(&parse_synctex(&sample()), "main.tex", 999).unwrap();
        assert_eq!(hit.page, 2);
    }

    #[test]
    fn returns_nothing_for_a_file_the_engine_never_read() {
        assert!(forward_search(&parse_synctex(&sample()), "nonexistent.tex", 1).is_none());
    }

    // ---- inverse search ------------------------------------------------

    #[test]
    fn resolves_a_click_inside_a_box_to_its_source_line() {
        let hit = inverse_search(&parse_synctex(&sample()), 1, 100.0, 138.0).unwrap();
        assert_eq!(hit.line, 12);
        assert_eq!(hit.file, "/tmp/project/main.tex");
    }

    #[test]
    fn resolves_a_click_to_the_file_that_produced_it() {
        let hit = inverse_search(&parse_synctex(&sample()), 1, 100.0, 198.0).unwrap();
        assert_eq!(hit.file, "/tmp/project/chapter2.tex");
    }

    #[test]
    fn prefers_the_nearest_line_vertically() {
        // Just below line 12's box: the answer should stay line 12 rather than
        // jumping to whatever shares its horizontal position elsewhere.
        let hit = inverse_search(&parse_synctex(&sample()), 1, 74.0, 141.0).unwrap();
        assert_eq!(hit.line, 12);
    }

    #[test]
    fn only_considers_records_on_the_clicked_page() {
        let hit = inverse_search(&parse_synctex(&sample()), 2, 100.0, 88.0).unwrap();
        assert_eq!(hit.line, 40);
    }

    #[test]
    fn returns_nothing_when_the_page_has_no_records() {
        assert!(inverse_search(&parse_synctex(&sample()), 99, 100.0, 100.0).is_none());
    }

    // ---- basename ------------------------------------------------------

    #[test]
    fn reduces_paths_to_their_filename() {
        assert_eq!(basename("/tmp/project/main.tex"), "main.tex");
        assert_eq!(basename("C:\\Users\\a\\main.tex"), "main.tex");
        assert_eq!(basename("main.tex"), "main.tex");
    }
}
