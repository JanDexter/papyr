//! Counters, labels, citation order and the section outline.
//!
//! `\ref` can point forward, so a single pass cannot resolve one: by the time
//! `\ref{fig:results}` is reached, the figure it names may not have been
//! numbered yet. This walks the tree once to assign every counter and build
//! the label table, and callers then read from it.
//!
//! Numbers are keyed by node position rather than recomputed by the caller.
//! Two independent implementations of LaTeX's counter rules would drift, and
//! the symptom — a figure captioned "Figure 3" that every `\ref` calls 2 — is
//! the kind of defect nobody notices until a reviewer does.
//!
//! Citation order lives here too. A numeric bibliography numbers entries by
//! first appearance in the text, not by their order in the .bib file, so that
//! order must be known before the first `\cite` renders.

use super::parse::{text_content, Node};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OutlineItem {
    /// Heading level: 0 part, 1 chapter, 2 section, 3 subsection, and so on.
    pub level: usize,
    /// Nesting depth normalised so the shallowest kind used becomes 0.
    pub depth: usize,
    /// Rendered number, empty for a starred heading.
    pub number: String,
    pub title: String,
    /// 1-based source line of the heading command.
    pub line: usize,
    /// True when the heading is starred and therefore unnumbered.
    pub starred: bool,
    /// Stable id for in-page navigation.
    pub id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct DocumentIndex {
    /// Label name to the number it refers to.
    pub labels: HashMap<String, String>,
    /// Cite keys in order of first appearance.
    pub cite_order: Vec<String>,
    pub outline: Vec<OutlineItem>,
    /// True when the class numbers headings from `\chapter`.
    pub has_chapters: bool,
}

/// Classes whose top-level division is `\chapter` rather than `\section`.
const CHAPTER_CLASSES: [&str; 5] = ["book", "report", "memoir", "scrbook", "scrreprt"];

/// Sectioning commands and their absolute level.
fn section_level(name: &str) -> Option<usize> {
    match name {
        "part" => Some(0),
        "chapter" => Some(1),
        "section" => Some(2),
        "subsection" => Some(3),
        "subsubsection" => Some(4),
        "paragraph" => Some(5),
        "subparagraph" => Some(6),
        _ => None,
    }
}

/// Float environments whose `\caption` is numbered.
fn float_counter(name: &str) -> Option<&'static str> {
    match name {
        "figure" | "figure*" | "wrapfigure" | "subfigure" => Some("figure"),
        "table" | "table*" | "longtable" => Some("table"),
        _ => None,
    }
}

/// Whether a maths source carries a numbered equation environment.
fn is_numbered_math(source: &str) -> bool {
    [
        "\\begin{equation}",
        "\\begin{align}",
        "\\begin{alignat}",
        "\\begin{gather}",
        "\\begin{multline}",
        "\\begin{flalign}",
        "\\begin{eqnarray}",
    ]
    .iter()
    .any(|marker| source.contains(marker))
}

/// The document class named in the preamble.
pub fn document_class(preamble: &[Node]) -> String {
    for node in preamble {
        if let Node::Command { name, args, .. } = node {
            if name == "documentclass" {
                if let Some(arg) = args.first() {
                    let class = text_content(arg).trim().to_string();
                    if !class.is_empty() {
                        return class;
                    }
                }
            }
        }
    }
    "article".to_string()
}

/// A stable, readable id for a heading, unique within the document.
fn heading_id(title: &str, ordinal: usize) -> String {
    let mut slug = String::new();
    let mut last_dash = true;
    for ch in title.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
            last_dash = false;
        } else if !last_dash {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= 48 {
            break;
        }
    }
    let slug = slug.trim_matches('-');

    if slug.is_empty() {
        format!("sec-{}", ordinal)
    } else {
        format!("sec-{}-{}", ordinal, slug)
    }
}

/// LaTeX's counter state.
///
/// `current` is what a following `\label` refers to. LaTeX's `\label` takes no
/// argument naming what it labels — it captures whichever counter was last
/// stepped — so tracking that explicitly is the only way to get `\ref`
/// pointing at the right thing.
struct Counters {
    section: [usize; 5],
    figure: usize,
    table: usize,
    equation: usize,
    ordinal: usize,
    current: String,
    has_chapters: bool,
}

impl Counters {
    fn new(has_chapters: bool) -> Self {
        Self {
            section: [0; 5],
            figure: 0,
            table: 0,
            equation: 0,
            ordinal: 0,
            current: String::new(),
            has_chapters,
        }
    }

    /// Formats the section counter down to `level`, skipping unused levels.
    fn section_number(&self, level: usize) -> String {
        let from = if self.has_chapters { 1 } else { 2 };
        (from..=level.min(self.section.len() - 1))
            .map(|i| self.section[i].to_string())
            .collect::<Vec<_>>()
            .join(".")
    }

    /// Floats are numbered within the chapter in book and report classes.
    fn float_prefix(&self) -> String {
        if self.has_chapters && self.section[1] > 0 {
            format!("{}.", self.section[1])
        } else {
            String::new()
        }
    }

    /// Steps the counters for a heading and returns its number and id.
    fn step_heading(&mut self, level: usize, starred: bool, title: &str) -> (String, String) {
        let mut number = String::new();

        if !starred && level < 5 {
            self.section[level] += 1;
            // Stepping a counter resets every finer one, which is why
            // section 2 begins again at subsection 2.1.
            for i in level + 1..self.section.len() {
                self.section[i] = 0;
            }
            // A new chapter restarts float and equation numbering too.
            if level == 1 {
                self.figure = 0;
                self.table = 0;
                self.equation = 0;
            }
            number = self.section_number(level);
            self.current = number.clone();
        }

        let id = heading_id(title, self.ordinal);
        self.ordinal += 1;
        (number, id)
    }
}

/// Walks the tree assigning counters, labels and citation order.
struct Indexer {
    counters: Counters,
    index: DocumentIndex,
}

impl Indexer {
    fn new(has_chapters: bool) -> Self {
        Self {
            counters: Counters::new(has_chapters),
            index: DocumentIndex { has_chapters, ..Default::default() },
        }
    }

    fn walk(&mut self, nodes: &[Node]) {
        for node in nodes {
            self.visit(node);
        }
    }

    fn visit(&mut self, node: &Node) {
        match node {
            Node::Command { name, args, .. } => self.visit_command(name, args),
            Node::Environment { name, children, .. } => self.visit_environment(name, children),
            Node::Group { children } => self.walk(children),
            Node::Math { source, .. } => {
                // A numbered maths environment steps the counter, and its
                // label lives inside the maths source rather than beside it.
                if is_numbered_math(source) {
                    self.counters.equation += 1;
                    self.counters.current = self.counters.equation.to_string();
                }
                for label in labels_in(source) {
                    self.index.labels.insert(label, self.counters.current.clone());
                }
            }
            _ => {}
        }
    }

    fn visit_command(&mut self, name: &str, args: &[Vec<Node>]) {
        let starred = name.ends_with('*');
        let bare = name.trim_end_matches('*');

        if let Some(level) = section_level(bare) {
            let title = args.first().map(|a| text_content(a)).unwrap_or_default();
            let title = title.trim().to_string();
            let (number, id) = self.counters.step_heading(level, starred, &title);

            self.index.outline.push(OutlineItem {
                level,
                depth: level, // normalised after the walk
                number,
                title: if title.is_empty() { "(untitled)".into() } else { title },
                line: 0, // the tree carries no source positions
                starred,
                id,
            });

            if let Some(arg) = args.first() {
                self.walk(arg);
            }
            return;
        }

        if bare == "label" {
            let name = args.first().map(|a| text_content(a)).unwrap_or_default();
            let name = name.trim();
            if !name.is_empty() {
                self.index
                    .labels
                    .insert(name.to_string(), self.counters.current.clone());
            }
            return;
        }

        if bare.ends_with("cite") || bare.starts_with("cite") || bare == "nocite" {
            let keys = args.first().map(|a| text_content(a)).unwrap_or_default();
            for key in keys.split(',') {
                let key = key.trim();
                if !key.is_empty() && !self.index.cite_order.iter().any(|k| k == key) {
                    self.index.cite_order.push(key.to_string());
                }
            }
            return;
        }

        for arg in args {
            self.walk(arg);
        }
    }

    fn visit_environment(&mut self, name: &str, children: &[Node]) {
        let counter = float_counter(name);

        match counter {
            Some("figure") => {
                self.counters.figure += 1;
                self.counters.current =
                    format!("{}{}", self.counters.float_prefix(), self.counters.figure);
            }
            Some("table") => {
                self.counters.table += 1;
                self.counters.current =
                    format!("{}{}", self.counters.float_prefix(), self.counters.table);
            }
            _ => {}
        }

        let saved = self.counters.current.clone();
        self.walk(children);
        // Leaving a float restores the enclosing context, so a `\label` after
        // it refers to the section rather than to the float.
        if counter.is_some() {
            self.counters.current = saved;
        }
    }
}

/// Every `\label{...}` in a raw source fragment.
fn labels_in(source: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = source;
    while let Some(at) = rest.find("\\label") {
        rest = &rest[at + "\\label".len()..];
        let trimmed = rest.trim_start();
        let Some(inner) = trimmed.strip_prefix('{') else { continue };
        let Some(close) = inner.find('}') else { continue };
        let key = inner[..close].trim();
        if !key.is_empty() {
            out.push(key.to_string());
        }
        rest = &inner[close..];
    }
    out
}

/// Normalises depth so the shallowest heading kind used becomes 0.
///
/// An `article` that only uses `\section` therefore indents from the left
/// margin rather than being pushed in by the two levels it never uses.
fn normalise_depth(outline: &mut [OutlineItem]) {
    let Some(shallowest) = outline.iter().map(|i| i.level).min() else {
        return;
    };
    for item in outline.iter_mut() {
        item.depth = item.level - shallowest;
    }
}

/// Builds the cross-reference index for a parsed document body.
pub fn index_document(body: &[Node], document_class: &str) -> DocumentIndex {
    let has_chapters = CHAPTER_CLASSES.contains(&document_class);
    let mut indexer = Indexer::new(has_chapters);
    indexer.walk(body);
    normalise_depth(&mut indexer.index.outline);
    indexer.index
}

/// The section outline of a source document, with line numbers.
///
/// A separate lexical scan rather than an AST walk, because the tree carries
/// no source positions and the outline panel has to scroll the editor to a
/// line. Parsing is deliberately tolerant: a heading that has briefly lost its
/// closing brace mid-keystroke should not make the whole outline vanish.
pub fn parse_outline(source: &str) -> Vec<OutlineItem> {
    let chars: Vec<char> = source.chars().collect();
    let mut items: Vec<OutlineItem> = Vec::new();
    let mut counters = Counters::new(source.contains("\\chapter"));
    let mut line = 1usize;
    let mut i = 0usize;
    let mut in_comment = false;

    while i < chars.len() {
        let ch = chars[i];

        if ch == '\n' {
            line += 1;
            in_comment = false;
            i += 1;
            continue;
        }
        if ch == '%' {
            // An escaped percent is a literal, not a comment.
            let escaped = i > 0 && chars[i - 1] == '\\';
            if !escaped {
                in_comment = true;
            }
            i += 1;
            continue;
        }
        if in_comment || ch != '\\' {
            i += 1;
            continue;
        }

        // Read the command name.
        let mut end = i + 1;
        while end < chars.len() && chars[end].is_ascii_alphabetic() {
            end += 1;
        }
        let name: String = chars[i + 1..end].iter().collect();
        let Some(level) = section_level(&name) else {
            i = end.max(i + 1);
            continue;
        };

        let mut cursor = end;
        let starred = cursor < chars.len() && chars[cursor] == '*';
        if starred {
            cursor += 1;
        }

        // An optional short-title argument may precede the real one.
        while cursor < chars.len() && chars[cursor].is_whitespace() {
            cursor += 1;
        }
        if cursor < chars.len() && chars[cursor] == '[' {
            let mut depth = 0i32;
            while cursor < chars.len() {
                match chars[cursor] {
                    '[' => depth += 1,
                    ']' => {
                        depth -= 1;
                        if depth == 0 {
                            cursor += 1;
                            break;
                        }
                    }
                    _ => {}
                }
                cursor += 1;
            }
            while cursor < chars.len() && chars[cursor].is_whitespace() {
                cursor += 1;
            }
        }

        if cursor >= chars.len() || chars[cursor] != '{' {
            i = cursor.max(i + 1);
            continue;
        }

        // Balanced group for the title, tolerating one that never closes.
        let title_start = cursor + 1;
        let mut depth = 0i32;
        let mut j = cursor;
        let mut title_end = chars.len();
        while j < chars.len() {
            match chars[j] {
                '\\' => j += 1,
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        title_end = j;
                        break;
                    }
                }
                _ => {}
            }
            j += 1;
        }

        let raw: String = chars[title_start..title_end.min(chars.len())].iter().collect();
        // Mid-keystroke the closing brace is missing; take the rest of the
        // line so the entry stays put rather than flickering out.
        let raw = raw.split('\n').next().unwrap_or("").to_string();
        let title = strip_markup(&raw);
        let (number, id) = counters.step_heading(level, starred, &title);

        items.push(OutlineItem {
            level,
            depth: level,
            number,
            title: if title.is_empty() { "(untitled)".into() } else { title },
            line,
            starred,
            id,
        });

        // Advance past the title, counting any newlines inside it.
        let consumed = title_end.min(chars.len());
        line += chars[i..consumed].iter().filter(|c| **c == '\n').count();
        i = (consumed + 1).max(i + 1);
    }

    normalise_depth(&mut items);
    items
}

/// Removes the commands most often found inside a heading, leaving plain text.
fn strip_markup(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    let mut out = String::new();
    let mut i = 0usize;

    while i < chars.len() {
        let ch = chars[i];
        if ch == '\\' {
            let mut end = i + 1;
            while end < chars.len() && chars[end].is_ascii_alphabetic() {
                end += 1;
            }
            if end == i + 1 {
                // An escaped literal such as `\&`.
                if end < chars.len() {
                    out.push(chars[end]);
                    i = end + 1;
                    continue;
                }
                i = end;
                continue;
            }
            i = end;
            // Swallow one following space, as TeX does after a control word.
            if i < chars.len() && chars[i] == ' ' {
                i += 1;
            }
            continue;
        }
        if ch == '{' || ch == '}' {
            i += 1;
            continue;
        }
        out.push(ch);
        i += 1;
    }

    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::super::parse::parse_latex;
    use super::*;

    fn index(source: &str) -> DocumentIndex {
        index_document(&parse_latex(source), "article")
    }

    fn index_as(source: &str, class: &str) -> DocumentIndex {
        index_document(&parse_latex(source), class)
    }

    // ---- document class ------------------------------------------------

    #[test]
    fn reads_the_class_from_the_preamble() {
        assert_eq!(document_class(&parse_latex("\\documentclass[11pt]{report}")), "report");
    }

    #[test]
    fn defaults_to_article() {
        assert_eq!(document_class(&parse_latex("\\usepackage{amsmath}")), "article");
    }

    // ---- section numbering ---------------------------------------------

    #[test]
    fn numbers_sections_and_subsections_hierarchically() {
        let src = "\\section{One}\n\\subsection{One A}\n\\subsection{One B}\n\\section{Two}\n\\subsection{Two A}";
        let numbers: Vec<String> = index(src).outline.iter().map(|e| e.number.clone()).collect();
        assert_eq!(numbers, ["1", "1.1", "1.2", "2", "2.1"]);
    }

    #[test]
    fn resets_finer_counters_when_a_coarser_one_steps() {
        let src = "\\section{A}\\subsection{a}\\subsubsection{i}\\section{B}\\subsection{b}";
        let numbers: Vec<String> = index(src).outline.iter().map(|e| e.number.clone()).collect();
        assert_eq!(numbers, ["1", "1.1", "1.1.1", "2", "2.1"]);
    }

    #[test]
    fn does_not_number_a_starred_heading() {
        let src = "\\section{One}\\section*{Unnumbered}\\section{Two}";
        let numbers: Vec<String> = index(src).outline.iter().map(|e| e.number.clone()).collect();
        assert_eq!(numbers, ["1", "", "2"]);
    }

    #[test]
    fn numbers_from_chapter_in_a_report() {
        let src = "\\chapter{First}\\section{Intro}\\subsection{Detail}";
        let numbers: Vec<String> =
            index_as(src, "report").outline.iter().map(|e| e.number.clone()).collect();
        assert_eq!(numbers, ["1", "1.1", "1.1.1"]);
    }

    #[test]
    fn omits_the_chapter_level_in_an_article() {
        let numbers: Vec<String> = index("\\section{A}\\subsection{b}")
            .outline
            .iter()
            .map(|e| e.number.clone())
            .collect();
        assert_eq!(numbers, ["1", "1.1"]);
    }

    #[test]
    fn gives_every_heading_a_distinct_id() {
        let outline = index("\\section{Intro}\\section{Intro}").outline;
        assert_ne!(outline[0].id, outline[1].id);
    }

    // ---- labels and references -----------------------------------------

    #[test]
    fn binds_a_label_to_the_section_it_follows() {
        let idx = index("\\section{One}\\label{sec:one}\\section{Two}\\label{sec:two}");
        assert_eq!(idx.labels["sec:one"], "1");
        assert_eq!(idx.labels["sec:two"], "2");
    }

    #[test]
    fn binds_a_label_inside_a_figure_to_the_figure_number() {
        let src = "\\section{One}\n\
                   \\begin{figure}\\caption{A}\\label{fig:a}\\end{figure}\n\
                   \\begin{figure}\\caption{B}\\label{fig:b}\\end{figure}";
        let idx = index(src);
        assert_eq!(idx.labels["fig:a"], "1");
        assert_eq!(idx.labels["fig:b"], "2");
    }

    #[test]
    fn counts_figures_and_tables_separately() {
        let src = "\\begin{figure}\\caption{F}\\label{f}\\end{figure}\n\
                   \\begin{table}\\caption{T}\\label{t}\\end{table}";
        let idx = index(src);
        assert_eq!(idx.labels["f"], "1");
        assert_eq!(idx.labels["t"], "1");
    }

    #[test]
    fn restores_the_section_context_after_a_float() {
        // A label after the figure belongs to the section, not the figure.
        let src = "\\section{Three}\\begin{figure}\\caption{F}\\end{figure}\\label{sec:three}";
        assert_eq!(index(src).labels["sec:three"], "1");
    }

    #[test]
    fn binds_a_label_inside_an_equation_to_the_equation_number() {
        let src = "\\begin{equation}a\\label{eq:a}\\end{equation}\n\
                   \\begin{equation}b\\label{eq:b}\\end{equation}";
        let idx = index(src);
        assert_eq!(idx.labels["eq:a"], "1");
        assert_eq!(idx.labels["eq:b"], "2");
    }

    #[test]
    fn does_not_number_a_starred_equation_environment() {
        let src = "\\begin{equation*}a\\end{equation*}\\begin{equation}b\\label{eq}\\end{equation}";
        assert_eq!(index(src).labels["eq"], "1");
    }

    #[test]
    fn numbers_floats_within_the_chapter_in_a_report() {
        let src = "\\chapter{Two}\\chapter{Three}\\begin{figure}\\caption{F}\\label{f}\\end{figure}";
        assert_eq!(index_as(src, "report").labels["f"], "2.1");
    }

    // ---- citation order ------------------------------------------------

    #[test]
    fn records_keys_by_first_appearance() {
        let src = "Text \\cite{zebra} more \\cite{apple} and \\cite{zebra} again.";
        assert_eq!(index(src).cite_order, ["zebra", "apple"]);
    }

    #[test]
    fn splits_a_multi_key_citation() {
        assert_eq!(index("\\cite{a,b, c}").cite_order, ["a", "b", "c"]);
    }

    #[test]
    fn picks_up_the_biblatex_spellings() {
        assert_eq!(index("\\parencite{a}\\textcite{b}\\citep{c}").cite_order, ["a", "b", "c"]);
    }

    #[test]
    fn counts_nocite_without_rendering_it() {
        assert_eq!(index("\\nocite{hidden}").cite_order, ["hidden"]);
    }

    // ---- outline -------------------------------------------------------

    #[test]
    fn records_level_title_and_number_for_each_heading() {
        let outline = index("\\section{Intro}\\subsection{Background}").outline;
        assert_eq!(outline[0].title, "Intro");
        assert_eq!(outline[0].level, 2);
        assert_eq!(outline[0].number, "1");
        assert_eq!(outline[1].title, "Background");
        assert_eq!(outline[1].level, 3);
    }

    #[test]
    fn strips_markup_from_a_heading_title() {
        let outline = index("\\section{The \\textbf{bold} truth}").outline;
        assert_eq!(outline[0].title, "The bold truth");
    }

    #[test]
    fn normalises_depth_to_the_shallowest_level_used() {
        // An article using only \section indents from the margin rather than
        // being pushed in by the part and chapter levels it never uses.
        let depths: Vec<usize> = parse_outline("\\section{A}\n\\subsection{B}")
            .iter()
            .map(|i| i.depth)
            .collect();
        assert_eq!(depths, [0, 1]);
    }

    #[test]
    fn keeps_relative_depth_from_chapter() {
        let depths: Vec<usize> = parse_outline("\\chapter{One}\n\\section{A}\n\\subsection{B}")
            .iter()
            .map(|i| i.depth)
            .collect();
        assert_eq!(depths, [0, 1, 2]);
    }

    #[test]
    fn records_the_line_of_each_heading() {
        let outline = parse_outline("intro\n\\section{A}\nbody\n\\section{B}");
        assert_eq!(outline[0].line, 2);
        assert_eq!(outline[1].line, 4);
    }

    #[test]
    fn marks_a_starred_heading_unnumbered() {
        let outline = parse_outline("\\section*{Acknowledgements}");
        assert!(outline[0].starred);
        assert_eq!(outline[0].title, "Acknowledgements");
    }

    #[test]
    fn ignores_a_heading_inside_a_comment() {
        let outline = parse_outline("% \\section{Draft}\n\\section{Real}");
        let titles: Vec<String> = outline.iter().map(|i| i.title.clone()).collect();
        assert_eq!(titles, ["Real"]);
    }

    #[test]
    fn returns_nothing_for_a_document_with_no_headings() {
        assert!(parse_outline("\\begin{document}hi\\end{document}").is_empty());
    }

    #[test]
    fn falls_back_to_a_placeholder_for_an_empty_title() {
        assert_eq!(parse_outline("\\section{}")[0].title, "(untitled)");
    }
}
