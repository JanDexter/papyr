//! Shared LaTeX build pass planning, bibliography backend detection, and
//! BibTeX log diagnostics (#1).
//!
//! Pure, dependency-free Rust so the exact same pass-planning state machine
//! runs natively in the desktop backend (`src-tauri`) and compiles cleanly to
//! `wasm32-unknown-unknown` for the browser compiler worker.

use crate::log::{parse_log, CompileError, ErrorType};
use serde::{Deserialize, Serialize};

/// Default maximum pdfLaTeX passes before stopping on an unsettled document.
pub const DEFAULT_MAX_PASSES: usize = 4;

/// Which bibliography processor a LaTeX project requires.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BibBackend {
    Bibtex,
    Biber,
}

/// One step in a multi-pass LaTeX build sequence.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BuildStep {
    Pdflatex,
    Bibtex,
    Biber,
}

/// Result of inspecting all `.tex` source files in a project before compiling.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBuildProfile {
    pub needs_bib: bool,
    pub bib_backend: BibBackend,
}

/// Strips TeX `%` comments from `src` while preserving escaped `\%`.
pub fn strip_tex_comments(src: &str) -> String {
    let mut out = String::with_capacity(src.len());
    for (idx, line) in src.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        let bytes = line.as_bytes();
        let mut i = 0;
        let mut cut = bytes.len();
        while i < bytes.len() {
            if bytes[i] == b'\\' {
                // Skip escaped character (`\%`, `\\`, etc.).
                i += 2;
                continue;
            }
            if bytes[i] == b'%' {
                cut = i;
                break;
            }
            i += 1;
        }
        out.push_str(&line[..cut]);
    }
    out
}

/// True when `tex_source` contains an uncommented bibliography macro
/// (`\bibliography{...}`, `\addbibresource{...}`, or `\printbibliography`).
pub fn has_bibliography_commands(tex_source: &str) -> bool {
    let clean = strip_tex_comments(tex_source);
    has_macro_with_brace(&clean, "\\bibliography")
        || has_macro_with_brace(&clean, "\\addbibresource")
        || has_standalone_macro(&clean, "\\printbibliography")
}

fn has_macro_with_brace(src: &str, macro_name: &str) -> bool {
    let mut rest = src;
    while let Some(pos) = rest.find(macro_name) {
        let after = &rest[pos + macro_name.len()..];
        let trimmed = after.trim_start_matches([' ', '\t', '\r', '\n']);
        if trimmed.starts_with('{') {
            return true;
        }
        rest = after;
    }
    false
}

fn has_standalone_macro(src: &str, macro_name: &str) -> bool {
    let mut rest = src;
    while let Some(pos) = rest.find(macro_name) {
        let after = &rest[pos + macro_name.len()..];
        if !after.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) {
            return true;
        }
        rest = after;
    }
    false
}

/// Detects whether `tex_source` loads `biblatex` requiring `Biber` (default
/// for `biblatex`) or `Bibtex` (`\usepackage[backend=bibtex]{biblatex}` or
/// plain BibTeX / `natbib`).
pub fn detect_bib_backend(tex_source: &str) -> BibBackend {
    let clean = strip_tex_comments(tex_source);
    let mut rest = clean.as_str();
    while let Some(pos) = rest.find("\\usepackage") {
        let after = &rest[pos + "\\usepackage".len()..];
        rest = after;
        // Must not be a longer macro like \usepackagefoo
        if after.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) {
            continue;
        }
        let mut cursor = after.trim_start_matches([' ', '\t', '\r', '\n']);
        let opts = if let Some(after_open) = cursor.strip_prefix('[') {
            let Some(close) = after_open.find(']') else {
                continue;
            };
            cursor = after_open[close + 1..].trim_start_matches([' ', '\t', '\r', '\n']);
            &after_open[..close]
        } else {
            ""
        };
        let Some(after_brace) = cursor.strip_prefix('{') else {
            continue;
        };
        let Some(close_brace) = after_brace.find('}') else {
            continue;
        };
        let packages = &after_brace[..close_brace];
        if packages.split(',').any(|p| p.trim() == "biblatex") {
            let compact: String = opts.chars().filter(|c| !c.is_whitespace()).collect();
            return if compact.contains("backend=bibtex") {
                BibBackend::Bibtex
            } else {
                BibBackend::Biber
            };
        }
    }
    BibBackend::Bibtex
}

/// Inspects all `.tex` files of a project to determine bibliography requirements.
pub fn analyze_project_sources<'a>(sources: impl IntoIterator<Item = &'a str>) -> ProjectBuildProfile {
    let mut needs_bib = false;
    let mut bib_backend = BibBackend::Bibtex;
    for src in sources {
        if has_bibliography_commands(src) {
            needs_bib = true;
        }
        if detect_bib_backend(src) == BibBackend::Biber {
            bib_backend = BibBackend::Biber;
        }
    }
    ProjectBuildProfile {
        needs_bib,
        bib_backend,
    }
}

/// True when a TeX log asks for another LaTeX pass to settle references,
/// citations, or hyperref outlines.
pub fn needs_rerun(log: &str) -> bool {
    const PATTERNS: [&str; 6] = [
        "Rerun to get",
        "Label(s) may have changed",
        "Please rerun LaTeX",
        "Rerun LaTeX",
        "There were undefined references",
        "Citation(s) may have changed",
    ];
    PATTERNS.iter().any(|p| log.contains(p))
}

/// True when `entries` contains at least one fatal/compilation error (warnings
/// alone do not stop subsequent passes or withhold the PDF).
pub fn has_errors(entries: &[CompileError]) -> bool {
    entries.iter().any(|e| e.error_type == ErrorType::Error)
}

/// Parses BibTeX `.blg` diagnostics that never appear in the pdfTeX `.log`.
pub fn parse_bibtex_log(blg: &str) -> Vec<CompileError> {
    let mut out = Vec::new();
    for raw in blg.lines() {
        let line = raw.trim_end_matches('\r');
        if let Some(rest) = line
            .strip_prefix("I couldn't open database file ")
            .or_else(|| line.strip_prefix("I couldn't open style file "))
        {
            out.push(CompileError {
                line: 0,
                message: format!("BibTeX could not open {}.", rest.trim()),
                error_type: ErrorType::Error,
            });
        } else if let Some(rest) = line.strip_prefix("Warning--") {
            out.push(CompileError {
                line: 0,
                message: format!("BibTeX: {}", rest.trim()),
                error_type: ErrorType::Warning,
            });
        } else if let Some((msg, tail)) = line.split_once("---line ") {
            if let Some((num_str, file)) = tail.split_once(" of file ") {
                if let Ok(line_num) = num_str.trim().parse::<i64>() {
                    out.push(CompileError {
                        line: line_num,
                        message: format!("BibTeX: {} ({})", msg.trim(), file.trim()),
                        error_type: ErrorType::Error,
                    });
                }
            }
        }
    }
    out
}

/// Deterministic pass-planning state machine for multi-pass LaTeX compilation.
#[derive(Debug, Clone)]
pub struct PassPlanner {
    needs_bib: bool,
    bib_backend: BibBackend,
    max_passes: usize,
    force_full_cycle: bool,
    pdflatex_passes: usize,
    bib_ran: bool,
    finished: bool,
}

impl PassPlanner {
    /// Adaptive pass planner: runs the minimum passes needed to settle a
    /// document (1 pass for a plain clean document, 3+ passes with BibTeX/Biber
    /// when bibliography commands are present, and extra passes up to
    /// `max_passes` whenever the log requests a rerun).
    pub fn adaptive(profile: ProjectBuildProfile, max_passes: usize) -> Self {
        Self {
            needs_bib: profile.needs_bib,
            bib_backend: profile.bib_backend,
            max_passes: max_passes.max(1),
            force_full_cycle: false,
            pdflatex_passes: 0,
            bib_ran: false,
            finished: false,
        }
    }

    /// Conservative `[Pdflatex, Bibtex, Pdflatex, Pdflatex]` plan used when
    /// source files are not pre-inspected, stopping immediately on error.
    pub fn full_bibtex_cycle() -> Self {
        Self {
            needs_bib: true,
            bib_backend: BibBackend::Bibtex,
            max_passes: 3,
            force_full_cycle: true,
            pdflatex_passes: 0,
            bib_ran: false,
            finished: false,
        }
    }

    /// Returns the next step to execute, or `None` once the build has settled
    /// or stopped on an error.
    pub fn next_step(&self) -> Option<BuildStep> {
        if self.finished {
            return None;
        }
        if self.pdflatex_passes == 0 {
            return Some(BuildStep::Pdflatex);
        }
        if self.needs_bib && !self.bib_ran {
            return Some(match self.bib_backend {
                BibBackend::Bibtex => BuildStep::Bibtex,
                BibBackend::Biber => BuildStep::Biber,
            });
        }
        if self.pdflatex_passes < self.max_passes {
            return Some(BuildStep::Pdflatex);
        }
        None
    }

    /// Advances the planner after executing `step`.
    pub fn record_step(&mut self, step: BuildStep, log: &str, entries: &[CompileError]) {
        match step {
            BuildStep::Bibtex | BuildStep::Biber => {
                self.bib_ran = true;
            }
            BuildStep::Pdflatex => {
                self.pdflatex_passes += 1;
                if has_errors(entries) {
                    self.finished = true;
                    return;
                }
                if self.pdflatex_passes >= self.max_passes {
                    self.finished = true;
                    return;
                }
                if self.force_full_cycle {
                    // Always finish the 3-pass bibtex cycle unless an error stopped it.
                    return;
                }
                // Adaptive mode: if bibliography is needed, run bib + at least 3 pdfLaTeX
                // passes (cite, typeset .bbl, settle refs); otherwise stop as soon as the
                // log does not ask for a rerun.
                let needs_more_for_bib = self.needs_bib && self.pdflatex_passes < 3;
                if !needs_more_for_bib && !needs_rerun(log) {
                    self.finished = true;
                }
            }
        }
    }
}

/// Executes a `PassPlanner` using a caller-supplied step runner and returns the
/// final pass's parsed diagnostics.
///
/// Only a failure to launch the very first `Pdflatex` step returns `Err` (which
/// distinguishes a missing TeX installation from a document error). A missing
/// `Bibtex`/`Biber` binary is treated as best-effort so documents still build.
pub fn run_planned_compile<F, E>(
    mut planner: PassPlanner,
    mut run: F,
) -> Result<Vec<CompileError>, E>
where
    F: FnMut(BuildStep) -> Result<String, E>,
{
    let mut entries = Vec::new();
    let mut ran_first_pdflatex = false;

    while let Some(step) = planner.next_step() {
        match step {
            BuildStep::Pdflatex => match run(step) {
                Ok(log) => {
                    ran_first_pdflatex = true;
                    entries = parse_log(&log);
                    planner.record_step(step, &log, &entries);
                }
                Err(e) if !ran_first_pdflatex => return Err(e),
                Err(_) => break,
            },
            BuildStep::Bibtex | BuildStep::Biber => {
                let _ = run(step);
                planner.record_step(step, "", &entries);
            }
        }
    }

    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLEAN_LOG: &str = "Output written on main.pdf (1 page, 52100 bytes).\n";
    const RERUN_LOG: &str =
        "LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right.\n";
    const FATAL_LOG: &str = "! Undefined control sequence.\nl.7 \\nosuch\n";

    #[test]
    fn strips_comments_but_keeps_escaped_percent() {
        assert!(!has_bibliography_commands("% \\bibliography{refs}"));
        assert!(has_bibliography_commands("100\\% \\bibliography{refs}"));
        assert!(has_bibliography_commands("line\\\\ % comment\n\\addbibresource{r.bib}"));
    }

    #[test]
    fn detects_biblatex_backend_accurately() {
        assert_eq!(detect_bib_backend("\\usepackage{biblatex}"), BibBackend::Biber);
        assert_eq!(
            detect_bib_backend("\\usepackage[style=ieee]{biblatex}"),
            BibBackend::Biber
        );
        assert_eq!(
            detect_bib_backend("\\usepackage[backend = bibtex, style=ieee]{biblatex}"),
            BibBackend::Bibtex
        );
        assert_eq!(detect_bib_backend("\\usepackage{natbib}"), BibBackend::Bibtex);
        assert_eq!(detect_bib_backend("% \\usepackage{biblatex}"), BibBackend::Bibtex);
    }

    #[test]
    fn adaptive_planner_runs_one_pass_for_clean_plain_document() {
        let profile = analyze_project_sources(["\\documentclass{article}\\begin{document}Hi\\end{document}"]);
        assert!(!profile.needs_bib);
        let mut steps = Vec::new();
        let errs = run_planned_compile(PassPlanner::adaptive(profile, 4), |step| -> Result<String, ()> {
            steps.push(step);
            Ok(CLEAN_LOG.to_string())
        })
        .unwrap();
        assert_eq!(steps, vec![BuildStep::Pdflatex]);
        assert!(errs.is_empty());
    }

    #[test]
    fn adaptive_planner_reruns_when_log_asks_and_caps_at_max_passes() {
        let profile = ProjectBuildProfile {
            needs_bib: false,
            bib_backend: BibBackend::Bibtex,
        };
        let mut steps = Vec::new();
        let mut count = 0;
        let _ = run_planned_compile(PassPlanner::adaptive(profile, 4), |step| -> Result<String, ()> {
            steps.push(step);
            count += 1;
            Ok(if count == 1 { RERUN_LOG } else { CLEAN_LOG }.to_string())
        })
        .unwrap();
        assert_eq!(steps, vec![BuildStep::Pdflatex, BuildStep::Pdflatex]);

        // Never settles -> capped at 4
        let mut capped = Vec::new();
        let _ = run_planned_compile(PassPlanner::adaptive(profile, 4), |step| -> Result<String, ()> {
            capped.push(step);
            Ok(RERUN_LOG.to_string())
        })
        .unwrap();
        assert_eq!(capped.len(), 4);
    }

    #[test]
    fn adaptive_planner_selects_biber_for_biblatex_and_stops_on_fatal_error() {
        let profile = analyze_project_sources([
            "\\documentclass{article}\\usepackage{biblatex}\\addbibresource{r.bib}\\begin{document}\\printbibliography\\end{document}",
        ]);
        assert!(profile.needs_bib);
        assert_eq!(profile.bib_backend, BibBackend::Biber);

        let mut steps = Vec::new();
        let _ = run_planned_compile(PassPlanner::adaptive(profile, 4), |step| -> Result<String, ()> {
            steps.push(step);
            Ok(CLEAN_LOG.to_string())
        })
        .unwrap();
        assert_eq!(
            steps,
            vec![
                BuildStep::Pdflatex,
                BuildStep::Biber,
                BuildStep::Pdflatex,
                BuildStep::Pdflatex,
            ]
        );

        // Fatal error on pass 1 skips Biber and reruns
        let mut err_steps = Vec::new();
        let errs = run_planned_compile(PassPlanner::adaptive(profile, 4), |step| -> Result<String, ()> {
            err_steps.push(step);
            Ok(FATAL_LOG.to_string())
        })
        .unwrap();
        assert_eq!(err_steps, vec![BuildStep::Pdflatex]);
        assert!(has_errors(&errs));
    }

    #[test]
    fn parses_bibtex_blg_diagnostics() {
        let blg = "\
I couldn't open database file nosuch.bib
Warning--I didn't find a database entry for \"ghost\"
Illegal, another \\bibstyle command---line 5 of file main.aux
This is BibTeX, Version 0.99d
";
        let diags = parse_bibtex_log(blg);
        assert_eq!(diags.len(), 3);
        assert_eq!(diags[0].error_type, ErrorType::Error);
        assert!(diags[0].message.contains("nosuch.bib"));
        assert_eq!(diags[1].error_type, ErrorType::Warning);
        assert_eq!(diags[2].line, 5);
        assert!(diags[2].message.contains("main.aux"));
    }
}
