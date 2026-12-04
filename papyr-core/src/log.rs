//! TeX engine log parsing.
//!
//! This is the module that motivated the crate. The same log had two parsers
//! — one here in Rust for the native compile path, one in TypeScript for the
//! server and in-browser paths — and they disagreed about what counted as an
//! error depending on which backend the user had selected. Now there is one.
//!
//! Every pattern is matched by hand rather than with the `regex` crate. They
//! are all prefixes and short scans, and `regex` would add several hundred
//! kilobytes to the WebAssembly artifact that ships to the browser.

use serde::{Deserialize, Serialize};

/// Severity of a log entry.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ErrorType {
    Error,
    Warning,
}

/// One diagnostic from the engine log.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompileError {
    /// 1-based source line, or 0 when the log did not name one.
    pub line: i64,
    pub message: String,
    #[serde(rename = "type")]
    pub error_type: ErrorType,
}

impl CompileError {
    fn error(line: i64, message: impl Into<String>) -> Self {
        Self { line, message: message.into(), error_type: ErrorType::Error }
    }

    fn warning(line: i64, message: impl Into<String>) -> Self {
        Self { line, message: message.into(), error_type: ErrorType::Warning }
    }
}

/// Parses a line number, treating anything invalid or negative as "unknown".
fn parse_line_number(text: &str) -> i64 {
    text.parse::<i64>().ok().filter(|n| *n >= 0).unwrap_or(0)
}

/// Finds `on input line N` anywhere in `text`.
fn input_line_of(text: &str) -> Option<i64> {
    const NEEDLE: &str = "on input line ";
    let start = text.find(NEEDLE)? + NEEDLE.len();
    let digits: String = text[start..].chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        None
    } else {
        Some(parse_line_number(&digits))
    }
}

/// Matches a `-file-line-error` header: `./main.tex:42: Undefined control
/// sequence.`
///
/// The scan looks for the `:<digits>: ` triple rather than splitting on the
/// last colon, because a Windows path (`C:\Users\...`) contains a colon that
/// is not the line separator.
pub fn parse_file_line_error(line: &str) -> Option<(i64, String)> {
    let bytes = line.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] != b':' {
            i += 1;
            continue;
        }

        let start = i + 1;
        let mut end = start;
        while end < bytes.len() && bytes[end].is_ascii_digit() {
            end += 1;
        }

        if end > start && end < bytes.len() && bytes[end] == b':' {
            let number = parse_line_number(&line[start..end]);
            let message = line[end + 1..].trim().to_string();
            if !message.is_empty() {
                return Some((number, message));
            }
        }

        i += 1;
    }

    None
}

/// Extracts `Citation 'key' ... undefined`, case-insensitively.
fn citation_undefined(text: &str) -> Option<String> {
    let lower = text.to_lowercase();
    let start = lower.find("citation")?;
    if !lower[start..].contains("undefined") {
        return None;
    }

    let rest = &text[start..];
    let open = rest.find(['`', '\''])?;
    let after = &rest[open + 1..];
    let close = after.find(['`', '\''])?;
    let key = &after[..close];

    if key.is_empty() {
        None
    } else {
        Some(key.to_string())
    }
}

/// Whether a line continues the previous warning: indented by at least two
/// spaces and carrying something other than whitespace.
fn is_continuation(line: &str) -> bool {
    line.starts_with("  ") && !line.trim().is_empty()
}

/// Joins the indented continuation lines that follow a wrapped warning.
///
/// Returns the assembled message and the index of the last line consumed.
fn gather_continuations(lines: &[&str], start: usize, initial: &str) -> (String, usize) {
    let mut message = initial.trim().to_string();
    let mut last = start;

    if message.ends_with('.') {
        return (message, last);
    }

    let limit = (start + 5).min(lines.len());
    for (offset, line) in lines.iter().enumerate().take(limit).skip(start + 1) {
        if !is_continuation(line) {
            break;
        }
        message.push(' ');
        message.push_str(line.trim());
        last = offset;
        if line.trim().ends_with('.') {
            break;
        }
    }

    (message, last)
}

/// Normalises a warning: pulls out its line number, collapses an undefined
/// citation to a short form, and drops the trailing full stop.
fn finish_warning(message: String) -> CompileError {
    let line = input_line_of(&message).unwrap_or(0);

    let message = match citation_undefined(&message) {
        Some(key) => format!("Citation '{}' undefined", key),
        None => message,
    };

    let message = message.trim_end().trim_end_matches('.').trim_end().to_string();
    CompileError::warning(line, message)
}

/// Reads a `! message` error, looking ahead for the `l.N` line TeX uses to
/// report where it stopped.
fn parse_bang_error(lines: &[&str], start: usize) -> Option<(CompileError, usize)> {
    let message = lines[start][2..].trim();
    if message.is_empty() {
        return None;
    }

    // `! ==> Fatal error occurred` summarises errors already reported; listing
    // it again only pads the panel.
    if message.starts_with("==>") {
        return None;
    }

    let mut full = message.to_string();
    let mut line_number = 0;
    let mut last = start;

    let limit = (start + 10).min(lines.len());
    for (offset, candidate) in lines.iter().enumerate().take(limit).skip(start + 1) {
        if let Some(rest) = candidate.strip_prefix("l.") {
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if !digits.is_empty() {
                line_number = parse_line_number(&digits);
                let context = rest[digits.len()..].trim();
                if !context.is_empty() && !full.contains(context) {
                    full = format!("{} {}", full, context).trim().to_string();
                }
                last = offset;
                break;
            }
        }

        if candidate.starts_with("! ") || candidate.starts_with("Here is how much") {
            break;
        }
    }

    Some((CompileError::error(line_number, full), last))
}

/// Parses raw engine log output into diagnostics.
///
/// Errors come first, then warnings, each sorted by line. That ordering is
/// what the log panel renders directly, so it lives here rather than being
/// re-derived by every caller.
pub fn parse_log(log: &str) -> Vec<CompileError> {
    if log.is_empty() {
        return Vec::new();
    }

    let lines: Vec<&str> = log.lines().collect();
    let mut errors: Vec<CompileError> = Vec::new();
    let mut warnings: Vec<CompileError> = Vec::new();

    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];

        // 1. `! Error message`
        if line.starts_with("! ") {
            if let Some((entry, next)) = parse_bang_error(&lines, i) {
                errors.push(entry);
                i = next + 1;
                continue;
            }
            i += 1;
            continue;
        }

        // 2. `./file.tex:42: message`
        if let Some((number, message)) = parse_file_line_error(line) {
            errors.push(CompileError::error(number, message));
            i += 1;
            continue;
        }

        // 3. `LaTeX Warning: ...`
        if let Some(rest) = line.strip_prefix("LaTeX Warning:") {
            let (message, next) = gather_continuations(&lines, i, rest);
            warnings.push(finish_warning(message));
            i = next + 1;
            continue;
        }

        // 4. `Package natbib Warning: ...`
        if let Some(rest) = package_warning(line) {
            let (message, next) = gather_continuations(&lines, i, rest);
            warnings.push(finish_warning(message));
            i = next + 1;
            continue;
        }

        // 5. An undefined citation reported without the `LaTeX Warning:` lead.
        if let Some(key) = citation_undefined(line) {
            let number = context_line_number(&lines, i);
            warnings.push(CompileError::warning(
                number,
                format!("Citation '{}' undefined", key),
            ));
            i += 1;
            continue;
        }

        i += 1;
    }

    errors.sort_by_key(|e| e.line);
    warnings.sort_by_key(|e| e.line);
    errors.extend(warnings);
    errors
}

/// The message part of `Package <name> Warning: ...`.
fn package_warning(line: &str) -> Option<&str> {
    let rest = line.strip_prefix("Package ")?;
    let marker = rest.find(" Warning:")?;
    // The package name must be a single word, or this is prose that happens
    // to begin with "Package".
    if rest[..marker].contains(' ') {
        return None;
    }
    Some(&rest[marker + " Warning:".len()..])
}

/// Looks for `on input line N` in the lines either side of `index`.
fn context_line_number(lines: &[&str], index: usize) -> i64 {
    let start = index.saturating_sub(2);
    let end = (index + 3).min(lines.len());
    for line in &lines[start..end] {
        if let Some(number) = input_line_of(line) {
            return number;
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_file_line_error_headers() {
        let (line, message) =
            parse_file_line_error("./main.tex:42: Undefined control sequence.").unwrap();
        assert_eq!(line, 42);
        assert_eq!(message, "Undefined control sequence.");
    }

    #[test]
    fn parses_windows_paths() {
        // A drive letter introduces a colon that is not the line separator.
        let (line, message) =
            parse_file_line_error("C:\\Users\\a\\main.tex:7: Missing $ inserted.").unwrap();
        assert_eq!(line, 7);
        assert_eq!(message, "Missing $ inserted.");
    }

    #[test]
    fn ignores_lines_without_a_line_number() {
        assert!(parse_file_line_error("This is just some log output").is_none());
        assert!(parse_file_line_error("Package: hyperref 2024-01-01").is_none());
    }

    #[test]
    fn reads_a_bang_error_with_an_l_continuation() {
        let errors = parse_log("! Undefined control sequence.\nl.13 \\badcommand\n");
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].line, 13);
        assert_eq!(errors[0].error_type, ErrorType::Error);
        assert!(errors[0].message.starts_with("Undefined control sequence."));
    }

    #[test]
    fn appends_context_from_the_l_line() {
        let errors = parse_log("! Undefined control sequence.\nl.13 \\badcommand\n");
        assert!(errors[0].message.contains("\\badcommand"));
    }

    #[test]
    fn skips_the_fatal_error_summary() {
        let log = "! ==> Fatal error occurred, no output PDF file produced!\n";
        assert!(parse_log(log).is_empty());
    }

    #[test]
    fn reads_a_latex_warning_with_its_input_line() {
        let errors = parse_log("LaTeX Warning: Reference `fig:a' undefined on input line 12.\n");
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].error_type, ErrorType::Warning);
        assert_eq!(errors[0].line, 12);
    }

    #[test]
    fn joins_a_wrapped_warning() {
        let log = "LaTeX Warning: There were undefined references\n  on input line 30.\n";
        let errors = parse_log(log);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].line, 30);
        assert!(errors[0].message.contains("undefined references"));
    }

    #[test]
    fn does_not_join_an_unindented_following_line() {
        let log = "LaTeX Warning: Something happened\nNot a continuation.\n";
        let errors = parse_log(log);
        assert!(!errors[0].message.contains("Not a continuation"));
    }

    #[test]
    fn shortens_an_undefined_citation() {
        let log = "LaTeX Warning: Citation `knuth1984' on page 1 undefined on input line 5.\n";
        let errors = parse_log(log);
        assert_eq!(errors[0].message, "Citation 'knuth1984' undefined");
        assert_eq!(errors[0].line, 5);
    }

    #[test]
    fn shortens_an_undefined_citation_in_a_package_warning_too() {
        // The TypeScript parser this replaces applied the shortening only to
        // `LaTeX Warning:` lines, so the identical problem rendered two ways
        // depending on which part of LaTeX reported it. natbib is the most
        // common source of undefined-citation warnings and reports them as
        // package warnings, which made the noisy form the common one.
        let log = "Package natbib Warning: Citation `x' undefined on input line 9.\n";
        let errors = parse_log(log);
        assert_eq!(errors[0].message, "Citation 'x' undefined");
        assert_eq!(errors[0].line, 9);
        assert_eq!(errors[0].error_type, ErrorType::Warning);
    }

    #[test]
    fn reads_a_package_warning() {
        let log = "Package natbib Warning: Citation `x' undefined on input line 9.\n";
        let errors = parse_log(log);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].error_type, ErrorType::Warning);
        assert_eq!(errors[0].line, 9);
    }

    #[test]
    fn does_not_treat_prose_beginning_with_package_as_a_warning() {
        // A package name is one word. Anything longer is prose that happens
        // to start with "Package" and contain " Warning:".
        assert!(package_warning("Package could not be Warning: prose").is_none());
        assert!(package_warning("Package font shape Warning: also prose").is_none());
    }

    #[test]
    fn accepts_any_single_word_package_name() {
        // `Package loading Warning:` is indistinguishable from a real package
        // warning — TeX formats genuine ones exactly this way — so it is
        // treated as one rather than guessed at.
        assert!(package_warning("Package loading Warning: message").is_some());
        assert!(package_warning("Package natbib Warning: message").is_some());
    }

    #[test]
    fn orders_errors_before_warnings_each_by_line() {
        let log = concat!(
            "LaTeX Warning: Late warning on input line 90.\n",
            "./main.tex:50: Second error.\n",
            "./main.tex:10: First error.\n",
            "LaTeX Warning: Early warning on input line 20.\n",
        );
        let errors = parse_log(log);
        let kinds: Vec<_> = errors.iter().map(|e| e.error_type).collect();
        assert_eq!(
            kinds,
            vec![ErrorType::Error, ErrorType::Error, ErrorType::Warning, ErrorType::Warning]
        );
        assert_eq!(errors.iter().map(|e| e.line).collect::<Vec<_>>(), vec![10, 50, 20, 90]);
    }

    #[test]
    fn returns_nothing_for_an_empty_log() {
        assert!(parse_log("").is_empty());
    }

    #[test]
    fn ignores_ordinary_log_chatter() {
        let log = concat!(
            "This is pdfTeX, Version 3.141592653\n",
            "(./main.tex\nLaTeX2e <2023-11-01>\n",
            "Output written on main.pdf (1 page, 12345 bytes).\n",
        );
        assert!(parse_log(log).is_empty());
    }

    #[test]
    fn serialises_to_the_shape_the_frontend_expects() {
        let entry = CompileError::error(3, "boom");
        let json = serde_json::to_string(&entry).unwrap();
        assert_eq!(json, r#"{"line":3,"message":"boom","type":"error"}"#);
    }
}
