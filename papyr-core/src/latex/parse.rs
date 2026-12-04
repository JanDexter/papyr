//! A LaTeX parser for a useful subset of the language.
//!
//! What this is: a recursive-descent parser producing a tree that callers
//! walk. What it is not: TeX. TeX is a macro language whose expansion is
//! Turing-complete, and nothing short of running it can say what a
//! `\newcommand` will produce. Anything built on this parser — an outline, a
//! word count, a preview — is therefore an approximation, and should say so
//! rather than presenting itself as the compiled article.
//!
//! Robustness is a hard requirement, not a nicety. The buffer this runs
//! against is re-parsed on every keystroke, so it spends most of its life
//! malformed: unterminated environments, unmatched braces, half-typed maths.
//! Every one of those must yield a usable tree rather than an error.

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Node {
    Text {
        value: String,
    },
    Group {
        children: Vec<Node>,
    },
    Command {
        name: String,
        optional: Option<String>,
        args: Vec<Vec<Node>>,
    },
    Environment {
        name: String,
        optional: Option<String>,
        args: Vec<Vec<Node>>,
        children: Vec<Node>,
        /// Literal body, for verbatim-like environments.
        raw: Option<String>,
    },
    Math {
        display: bool,
        source: String,
    },
    #[serde(rename = "parbreak")]
    ParBreak,
    #[serde(rename = "linebreak")]
    LineBreak,
    /// An unescaped `&`: a column separator in tabular and align. Kept
    /// distinct from the literal ampersand `\&` produces, which is a text
    /// node — otherwise a cell containing "AT&T" would split in two.
    #[serde(rename = "align-tab")]
    AlignTab,
}

/// Argument counts for the commands the callers understand.
///
/// Without this the parser has to guess, and guessing greedily is wrong in
/// both directions: `\textbf{a}{b}` would swallow `{b}` as a second argument
/// and drop it, while `\LaTeX{}` would lose the empty group that separates it
/// from the following word. A command absent from this table takes no
/// arguments, so a group after it parses as an ordinary group and its
/// contents still survive.
fn arity(name: &str) -> usize {
    match name {
        // Sectioning
        "part" | "chapter" | "section" | "subsection" | "subsubsection" | "paragraph"
        | "subparagraph" => 1,
        // Title block
        "title" | "author" | "date" | "thanks" => 1,
        // Font and emphasis
        "textbf" | "textit" | "textrm" | "textsf" | "texttt" | "textsc" | "textnormal"
        | "textmd" | "textup" | "textsl" | "emph" | "underline" | "uline" | "sout"
        | "textsuperscript" | "textsubscript" | "mbox" | "text" => 1,
        // Structure and references
        "label" | "ref" | "eqref" | "pageref" | "autoref" | "nameref" | "cref" | "Cref"
        | "caption" | "footnote" | "footnotetext" => 1,
        "cite" | "citep" | "citet" | "citeauthor" | "citeyear" | "nocite" | "parencite"
        | "textcite" => 1,
        // Graphics and links
        "includegraphics" | "url" | "hyperref" => 1,
        "href" => 2,
        // Preamble — parsed so their arguments never leak into the body
        "documentclass" | "usepackage" | "bibliographystyle" | "bibliography"
        | "addbibresource" | "geometry" | "graphicspath" => 1,
        "newcommand" | "renewcommand" | "setlength" | "textcolor" | "colorbox" => 2,
        "definecolor" => 3,
        // Spacing
        "vspace" | "hspace" => 1,
        "rule" => 2,
        // Bibliography
        "bibitem" => 1,
        _ => 0,
    }
}

/// Commands that take an optional `[...]` before their braced arguments.
fn takes_optional(name: &str) -> bool {
    matches!(
        name,
        "includegraphics"
            | "documentclass"
            | "usepackage"
            | "item"
            | "caption"
            | "cite"
            | "citep"
            | "citet"
            | "parencite"
            | "textcite"
            | "bibitem"
            | "geometry"
            | "newcommand"
            | "renewcommand"
            | "part"
            | "chapter"
            | "section"
            | "subsection"
            | "subsubsection"
            | "paragraph"
            | "sout"
            | "rule"
    )
}

/// Environments whose body is taken literally, with no command parsing.
fn is_verbatim_env(name: &str) -> bool {
    matches!(
        name,
        "verbatim" | "Verbatim" | "lstlisting" | "minted" | "alltt" | "comment"
    )
}

/// Environments handed to a maths renderer whole.
///
/// Splitting these into nodes and reassembling them would lose exactly the
/// alignment information they exist to express.
pub fn is_math_env(name: &str) -> bool {
    matches!(
        name,
        "equation"
            | "equation*"
            | "align"
            | "align*"
            | "alignat"
            | "alignat*"
            | "gather"
            | "gather*"
            | "multline"
            | "multline*"
            | "eqnarray"
            | "eqnarray*"
            | "flalign"
            | "flalign*"
            | "displaymath"
            | "split"
            | "aligned"
            | "gathered"
    )
}

/// Environments taking braced arguments (a column spec, a width).
fn env_arity(name: &str) -> usize {
    match name {
        "tabular" | "array" | "longtable" | "minipage" | "thebibliography" => 1,
        "tabularx" | "wrapfigure" => 2,
        _ => 0,
    }
}

fn env_takes_optional(name: &str) -> bool {
    matches!(
        name,
        "figure"
            | "table"
            | "tabular"
            | "minipage"
            | "algorithm"
            | "lstlisting"
            | "subfigure"
            | "wrapfigure"
            | "longtable"
            | "tabularx"
    )
}

/// Escapes standing for one literal character.
///
/// `\\` is deliberately absent: in TeX it is a line break, not an escaped
/// backslash, and it is handled before this is consulted.
fn char_escape(ch: char) -> Option<&'static str> {
    match ch {
        '{' => Some("{"),
        '}' => Some("}"),
        '$' => Some("$"),
        '&' => Some("&"),
        '#' => Some("#"),
        '_' => Some("_"),
        '%' => Some("%"),
        '~' => Some("~"),
        ' ' => Some(" "),
        ',' | ';' | ':' => Some(" "),
        _ => None,
    }
}

struct Parser<'a> {
    src: &'a [char],
    pos: usize,
}

impl<'a> Parser<'a> {
    fn new(src: &'a [char]) -> Self {
        Self { src, pos: 0 }
    }

    fn at_end(&self) -> bool {
        self.pos >= self.src.len()
    }

    fn rest_string(&self) -> String {
        self.src[self.pos..].iter().collect()
    }

    /// Parses until end of input, or until `\end{stop_at}` when given.
    fn parse_nodes(&mut self, stop_at: Option<&str>) -> Vec<Node> {
        let mut nodes = Vec::new();

        while !self.at_end() {
            if let Some(stop) = stop_at {
                if self.peek_end().as_deref() == Some(stop) {
                    break;
                }
            }
            if self.src[self.pos] == '}' {
                break; // closing brace of an enclosing group
            }

            let before = self.pos;
            if let Some(node) = self.parse_node() {
                nodes.push(node);
            }
            // A handler that consumed nothing would spin forever on malformed
            // input, and malformed is the normal state mid-keystroke.
            if self.pos == before {
                self.pos += 1;
            }
        }

        nodes
    }

    /// Whether the cursor sits on `\end{name}`, and if so which name.
    fn peek_end(&self) -> Option<String> {
        if self.src[self.pos] != '\\' {
            return None;
        }
        let rest = self.rest_string();
        let after = rest.strip_prefix("\\end")?;
        let after = after.trim_start();
        let inner = after.strip_prefix('{')?;
        let close = inner.find('}')?;
        Some(inner[..close].to_string())
    }

    fn parse_node(&mut self) -> Option<Node> {
        let ch = self.src[self.pos];

        if ch == '%' {
            self.skip_comment();
            return None;
        }
        if ch == '{' {
            return Some(self.parse_group());
        }
        if ch == '$' {
            return Some(self.parse_dollar_math());
        }
        if ch == '\\' {
            return self.parse_backslash();
        }
        if ch == '&' {
            self.pos += 1;
            return Some(Node::AlignTab);
        }

        if ch.is_whitespace() {
            let start = self.pos;
            while !self.at_end() && self.src[self.pos].is_whitespace() {
                self.pos += 1;
            }
            let newlines = self.src[start..self.pos].iter().filter(|c| **c == '\n').count();
            // A blank line is a paragraph break; any other whitespace run
            // collapses to a single space, as TeX itself does.
            return Some(if newlines >= 2 {
                Node::ParBreak
            } else {
                Node::Text { value: " ".into() }
            });
        }

        Some(self.parse_text())
    }

    /// A comment runs to end of line and swallows the newline, so the next
    /// line joins on rather than starting a paragraph.
    fn skip_comment(&mut self) {
        while !self.at_end() && self.src[self.pos] != '\n' {
            self.pos += 1;
        }
        if !self.at_end() {
            self.pos += 1;
        }
    }

    fn parse_group(&mut self) -> Node {
        self.pos += 1; // consume '{'
        let children = self.parse_nodes(None);
        if !self.at_end() && self.src[self.pos] == '}' {
            self.pos += 1;
        }
        Node::Group { children }
    }

    fn parse_dollar_math(&mut self) -> Node {
        let display = self.pos + 1 < self.src.len() && self.src[self.pos + 1] == '$';
        let delim_len = if display { 2 } else { 1 };
        self.pos += delim_len;

        let start = self.pos;
        while !self.at_end() {
            if self.src[self.pos] == '\\' {
                self.pos = (self.pos + 2).min(self.src.len());
                continue;
            }
            if self.src[self.pos] == '$'
                && (!display || (self.pos + 1 < self.src.len() && self.src[self.pos + 1] == '$'))
            {
                break;
            }
            self.pos += 1;
        }

        let source: String = self.src[start..self.pos].iter().collect();
        self.pos = (self.pos + delim_len).min(self.src.len());
        Node::Math { display, source }
    }

    fn parse_backslash(&mut self) -> Option<Node> {
        let next = self.src.get(self.pos + 1).copied();

        // `\\` is a line break. The literal character is `\textbackslash`.
        if next == Some('\\') {
            self.pos += 2;
            // An optional `[2ex]` vertical skip may follow; spacing only.
            let save = self.pos;
            while !self.at_end() && (self.src[self.pos] == ' ' || self.src[self.pos] == '\t') {
                self.pos += 1;
            }
            if !self.at_end() && self.src[self.pos] == '[' {
                while !self.at_end() && self.src[self.pos] != ']' {
                    self.pos += 1;
                }
                if !self.at_end() {
                    self.pos += 1;
                }
            } else {
                self.pos = save;
            }
            return Some(Node::LineBreak);
        }

        if next == Some('[') || next == Some('(') {
            let display = next == Some('[');
            let close = if display { "\\]" } else { "\\)" };
            self.pos += 2;
            let start = self.pos;
            let rest = self.rest_string();
            match rest.find(close) {
                Some(byte_idx) => {
                    let char_len = rest[..byte_idx].chars().count();
                    self.pos = start + char_len;
                    let source: String = self.src[start..self.pos].iter().collect();
                    self.pos = (self.pos + 2).min(self.src.len());
                    return Some(Node::Math { display, source });
                }
                None => {
                    self.pos = self.src.len();
                    let source: String = self.src[start..].iter().collect();
                    return Some(Node::Math { display, source });
                }
            }
        }

        if let Some(ch) = next {
            if !ch.is_ascii_alphabetic() {
                if let Some(literal) = char_escape(ch) {
                    self.pos += 2;
                    return Some(Node::Text { value: literal.into() });
                }
            }
        }

        // A command name: letters and @, optionally starred.
        let name_start = self.pos + 1;
        let mut end = name_start;
        while end < self.src.len() && (self.src[end].is_ascii_alphabetic() || self.src[end] == '@') {
            end += 1;
        }
        if end == name_start {
            // A lone backslash before punctuation we do not recognise.
            self.pos = (self.pos + 2).min(self.src.len());
            return next.map(|c| Node::Text { value: c.to_string() });
        }
        if end < self.src.len() && self.src[end] == '*' {
            end += 1;
        }
        let name: String = self.src[name_start..end].iter().collect();
        self.pos = end;

        if name == "begin" {
            return Some(self.parse_environment());
        }
        if name == "end" {
            // Only reachable for an `\end` matching no open environment; drop
            // its argument so it cannot surface as body text.
            self.read_braced_raw();
            return None;
        }

        Some(self.parse_command_args(name))
    }

    fn parse_command_args(&mut self, name: String) -> Node {
        let bare = name.trim_end_matches('*');
        let optional = if takes_optional(bare) {
            self.read_optional()
        } else {
            None
        };

        let mut args = Vec::new();
        for _ in 0..arity(bare) {
            self.skip_space_within_args();
            if self.at_end() || self.src[self.pos] != '{' {
                break;
            }
            if let Node::Group { children } = self.parse_group() {
                args.push(children);
            }
        }

        Node::Command { name, optional, args }
    }

    /// Consumes space between a command and its argument, but never a
    /// paragraph break: `\section` followed by a blank line has no argument,
    /// and the group after that blank line is body text.
    fn skip_space_within_args(&mut self) {
        let start = self.pos;
        let mut i = self.pos;
        while i < self.src.len() && self.src[i].is_whitespace() {
            i += 1;
        }
        let newlines = self.src[start..i].iter().filter(|c| **c == '\n').count();
        if newlines < 2 {
            self.pos = i;
        }
    }

    fn read_optional(&mut self) -> Option<String> {
        self.skip_space_within_args();
        if self.at_end() || self.src[self.pos] != '[' {
            return None;
        }

        let mut depth = 0i32;
        let start = self.pos + 1;
        let mut i = self.pos;
        while i < self.src.len() {
            match self.src[i] {
                '[' => depth += 1,
                ']' => {
                    depth -= 1;
                    if depth == 0 {
                        let value: String = self.src[start..i].iter().collect();
                        self.pos = i + 1;
                        return Some(value);
                    }
                }
                _ => {}
            }
            i += 1;
        }
        None
    }

    /// Reads a `{...}` group as raw text, for arguments never rendered.
    fn read_braced_raw(&mut self) -> String {
        self.skip_space_within_args();
        if self.at_end() || self.src[self.pos] != '{' {
            return String::new();
        }

        let mut depth = 0i32;
        let start = self.pos + 1;
        let mut i = self.pos;
        while i < self.src.len() {
            match self.src[i] {
                '\\' => i += 1,
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        let value: String = self.src[start..i].iter().collect();
                        self.pos = i + 1;
                        return value;
                    }
                }
                _ => {}
            }
            i += 1;
        }

        self.pos = self.src.len();
        self.src[start.min(self.src.len())..].iter().collect()
    }

    fn parse_environment(&mut self) -> Node {
        let name = self.read_braced_raw();

        if is_verbatim_env(&name) {
            if env_takes_optional(&name) {
                self.read_optional();
            }
            return Node::Environment {
                name: name.clone(),
                optional: None,
                args: Vec::new(),
                children: Vec::new(),
                raw: Some(self.read_until_end(&name)),
            };
        }

        if is_math_env(&name) {
            let raw = self.read_until_end(&name);
            // `split`, `aligned` and `gathered` are only valid nested inside
            // another maths environment, so they go over without a wrapper.
            let bare = matches!(name.as_str(), "split" | "aligned" | "gathered");
            let source = if bare {
                raw
            } else {
                format!("\\begin{{{}}}{}\\end{{{}}}", name, raw, name)
            };
            return Node::Math { display: true, source };
        }

        let optional = if env_takes_optional(&name) {
            self.read_optional()
        } else {
            None
        };

        let mut args = Vec::new();
        for _ in 0..env_arity(&name) {
            self.skip_space_within_args();
            if self.at_end() || self.src[self.pos] != '{' {
                break;
            }
            if let Node::Group { children } = self.parse_group() {
                args.push(children);
            }
        }

        let children = self.parse_nodes(Some(&name));
        self.consume_end(&name);

        Node::Environment { name, optional, args, children, raw: None }
    }

    /// Everything up to the matching `\end{name}`, which is consumed.
    fn read_until_end(&mut self, name: &str) -> String {
        let rest = self.rest_string();
        let marker = format!("\\end{{{}}}", name);

        match rest.find(&marker) {
            Some(byte_idx) => {
                let char_len = rest[..byte_idx].chars().count();
                let raw: String = self.src[self.pos..self.pos + char_len].iter().collect();
                self.pos += char_len + marker.chars().count();
                raw
            }
            None => {
                // Unterminated: take the rest of the document rather than
                // discarding it, since that is the normal state while the
                // closing line is being typed.
                let raw: String = self.src[self.pos..].iter().collect();
                self.pos = self.src.len();
                raw
            }
        }
    }

    fn consume_end(&mut self, name: &str) {
        let rest = self.rest_string();
        let marker = format!("\\end{{{}}}", name);
        if rest.starts_with(&marker) {
            self.pos += marker.chars().count();
            return;
        }
        // Tolerate whitespace between `\end` and its brace.
        if let Some(after) = rest.strip_prefix("\\end") {
            let trimmed = after.trim_start();
            let expected = format!("{{{}}}", name);
            if trimmed.starts_with(&expected) {
                let consumed = rest.len() - trimmed.len() + expected.len();
                self.pos += rest[..consumed].chars().count();
            }
        }
    }

    /// A run of ordinary characters, with TeX's input ligatures applied.
    fn parse_text(&mut self) -> Node {
        let start = self.pos;
        while !self.at_end() {
            let ch = self.src[self.pos];
            if ch == '\\' || ch == '{' || ch == '}' || ch == '$' || ch == '%' || ch == '&'
                || ch.is_whitespace()
            {
                break;
            }
            self.pos += 1;
        }
        if self.pos == start {
            self.pos += 1;
            return Node::Text { value: self.src[start].to_string() };
        }
        let raw: String = self.src[start..self.pos].iter().collect();
        Node::Text { value: apply_ligatures(&raw) }
    }
}

/// TeX's input ligatures for dashes and quotation marks.
pub fn apply_ligatures(text: &str) -> String {
    text.replace("?`", "\u{00bf}")
        .replace("!`", "\u{00a1}")
        .replace("---", "\u{2014}")
        .replace("--", "\u{2013}")
        .replace("``", "\u{201c}")
        .replace("''", "\u{201d}")
        .replace('`', "\u{2018}")
        .replace('\'', "\u{2019}")
}

/// Parses a LaTeX document or fragment into a node tree.
pub fn parse_latex(source: &str) -> Vec<Node> {
    let chars: Vec<char> = source.chars().collect();
    Parser::new(&chars).parse_nodes(None)
}

/// Splits a document into preamble and body, parsing both.
///
/// The preamble carries `\title`, `\author` and `\date`. A fragment with no
/// `\begin{document}` is treated as a body, so this works on a file that is
/// `\input` into a larger project.
pub fn split_document(source: &str) -> (Vec<Node>, Vec<Node>) {
    const BEGIN: &str = "\\begin{document}";
    const END: &str = "\\end{document}";

    let Some(begin) = source.find(BEGIN) else {
        return (Vec::new(), parse_latex(source));
    };

    let preamble = &source[..begin];
    let after = &source[begin + BEGIN.len()..];
    let body = match after.find(END) {
        Some(end) => &after[..end],
        None => after,
    };

    (parse_latex(preamble), parse_latex(body))
}

/// The text content of a node tree, with markup discarded.
pub fn text_content(nodes: &[Node]) -> String {
    let mut out = String::new();
    for node in nodes {
        match node {
            Node::Text { value } => out.push_str(value),
            Node::Group { children } => out.push_str(&text_content(children)),
            Node::Command { args, .. } => {
                for arg in args {
                    out.push_str(&text_content(arg));
                }
            }
            Node::Environment { children, raw, .. } => match raw {
                Some(literal) => out.push_str(literal),
                None => out.push_str(&text_content(children)),
            },
            Node::Math { source, .. } => out.push_str(source),
            Node::LineBreak | Node::AlignTab => out.push(' '),
            Node::ParBreak => out.push_str("\n\n"),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The first node matching a predicate, depth-first.
    fn find<'a>(nodes: &'a [Node], pred: &dyn Fn(&Node) -> bool) -> Option<&'a Node> {
        for node in nodes {
            if pred(node) {
                return Some(node);
            }
            let children: Vec<&Vec<Node>> = match node {
                Node::Group { children } => vec![children],
                Node::Environment { children, args, .. } => {
                    let mut v: Vec<&Vec<Node>> = args.iter().collect();
                    v.push(children);
                    v
                }
                Node::Command { args, .. } => args.iter().collect(),
                _ => vec![],
            };
            for child in children {
                if let Some(hit) = find(child, pred) {
                    return Some(hit);
                }
            }
        }
        None
    }

    // ---- text ----------------------------------------------------------

    #[test]
    fn reads_plain_text() {
        assert_eq!(text_content(&parse_latex("hello")), "hello");
    }

    #[test]
    fn collapses_a_whitespace_run_to_one_space() {
        assert_eq!(text_content(&parse_latex("a   \n  b")), "a b");
    }

    #[test]
    fn treats_a_blank_line_as_a_paragraph_break() {
        let nodes = parse_latex("one\n\ntwo");
        assert!(nodes.iter().any(|n| matches!(n, Node::ParBreak)));
    }

    #[test]
    fn drops_a_comment_and_the_newline_that_ends_it() {
        // The idiom for joining two source lines with no space between them.
        assert_eq!(text_content(&parse_latex("a% note\nb")), "ab");
    }

    #[test]
    fn keeps_a_space_that_precedes_a_comment() {
        // TeX only swallows from the % onward, so the space before survives.
        assert_eq!(text_content(&parse_latex("a % note\nb")), "a b");
    }

    #[test]
    fn keeps_an_escaped_percent_as_text() {
        assert_eq!(text_content(&parse_latex("100\\% done")), "100% done");
    }

    #[test]
    fn applies_tex_input_ligatures() {
        assert_eq!(apply_ligatures("a---b"), "a\u{2014}b");
        assert_eq!(apply_ligatures("a--b"), "a\u{2013}b");
        assert_eq!(apply_ligatures("``quoted''"), "\u{201c}quoted\u{201d}");
    }

    // ---- commands ------------------------------------------------------

    #[test]
    fn reads_a_command_with_one_argument() {
        let nodes = parse_latex("\\section{Intro}");
        assert!(matches!(&nodes[0], Node::Command { name, .. } if name == "section"));
        assert_eq!(text_content(&nodes), "Intro");
    }

    #[test]
    fn respects_declared_arity_instead_of_swallowing_groups() {
        // \textbf takes one argument. Greedily absorbing the second group
        // would drop "b" from the output entirely.
        let nodes = parse_latex("\\textbf{a}{b}");
        let Node::Command { args, .. } = &nodes[0] else {
            panic!("expected a command");
        };
        assert_eq!(args.len(), 1);
        assert_eq!(text_content(&nodes), "ab");
    }

    #[test]
    fn leaves_a_group_after_a_zero_arity_command_alone() {
        let nodes = parse_latex("\\LaTeX{} rocks");
        assert_eq!(text_content(&nodes), " rocks");
        assert!(nodes.iter().any(|n| matches!(n, Node::Group { .. })));
    }

    #[test]
    fn reads_an_optional_argument() {
        let nodes = parse_latex("\\includegraphics[width=0.8\\textwidth]{fig.png}");
        let Node::Command { optional, name, .. } = &nodes[0] else {
            panic!("expected a command");
        };
        assert_eq!(name, "includegraphics");
        assert_eq!(optional.as_deref(), Some("width=0.8\\textwidth"));
    }

    #[test]
    fn reads_a_two_argument_command() {
        let nodes = parse_latex("\\href{https://example.com}{link}");
        let Node::Command { args, .. } = &nodes[0] else {
            panic!("expected a command");
        };
        assert_eq!(args.len(), 2);
        assert_eq!(text_content(&args[1]), "link");
    }

    #[test]
    fn does_not_take_an_argument_across_a_paragraph_break() {
        let nodes = parse_latex("\\section\n\n{not a title}");
        let Node::Command { args, .. } = &nodes[0] else {
            panic!("expected a command");
        };
        assert!(args.is_empty());
    }

    #[test]
    fn treats_a_double_backslash_as_a_line_break() {
        let nodes = parse_latex("a \\\\ b");
        assert!(nodes.iter().any(|n| matches!(n, Node::LineBreak)));
    }

    #[test]
    fn discards_the_optional_skip_after_a_line_break() {
        assert!(!text_content(&parse_latex("a \\\\[2ex] b")).contains("2ex"));
    }

    #[test]
    fn keeps_a_starred_command_name() {
        let nodes = parse_latex("\\section*{Notes}");
        assert!(matches!(&nodes[0], Node::Command { name, .. } if name == "section*"));
    }

    // ---- maths ---------------------------------------------------------

    #[test]
    fn reads_inline_maths() {
        assert_eq!(
            parse_latex("$x^2$")[0],
            Node::Math { display: false, source: "x^2".into() }
        );
    }

    #[test]
    fn reads_display_maths() {
        assert_eq!(
            parse_latex("$$x^2$$")[0],
            Node::Math { display: true, source: "x^2".into() }
        );
    }

    #[test]
    fn reads_bracket_delimiters() {
        assert_eq!(
            parse_latex("\\[x^2\\]")[0],
            Node::Math { display: true, source: "x^2".into() }
        );
        assert_eq!(
            parse_latex("\\(x^2\\)")[0],
            Node::Math { display: false, source: "x^2".into() }
        );
    }

    #[test]
    fn does_not_end_maths_on_an_escaped_dollar() {
        let Node::Math { source, .. } = &parse_latex("$a \\$ b$")[0] else {
            panic!("expected maths");
        };
        assert_eq!(source, "a \\$ b");
    }

    #[test]
    fn hands_a_maths_environment_over_whole() {
        let node = &parse_latex("\\begin{align}a &= b\\end{align}")[0];
        let Node::Math { source, display } = node else {
            panic!("expected maths");
        };
        assert!(display);
        // Alignment markers must survive: splitting the body into nodes and
        // reassembling would lose exactly what align exists to express.
        assert!(source.contains("&="));
        assert!(source.contains("\\begin{align}"));
    }

    // ---- environments --------------------------------------------------

    #[test]
    fn reads_an_environment_and_its_children() {
        let node = &parse_latex("\\begin{itemize}\\item one\\end{itemize}")[0];
        assert!(matches!(node, Node::Environment { name, .. } if name == "itemize"));
    }

    #[test]
    fn nests_environments() {
        let nodes = parse_latex("\\begin{figure}\\begin{center}x\\end{center}\\end{figure}");
        let inner = find(&nodes, &|n| {
            matches!(n, Node::Environment { name, .. } if name == "center")
        });
        assert!(inner.is_some());
    }

    #[test]
    fn takes_a_tabular_column_spec_as_an_argument() {
        let node = &parse_latex("\\begin{tabular}{|l|c|}a\\end{tabular}")[0];
        let Node::Environment { args, .. } = node else {
            panic!("expected an environment");
        };
        assert_eq!(text_content(&args[0]), "|l|c|");
    }

    #[test]
    fn keeps_a_verbatim_body_literal() {
        let node = &parse_latex("\\begin{verbatim}\n\\not{a}command\n\\end{verbatim}")[0];
        let Node::Environment { raw, .. } = node else {
            panic!("expected an environment");
        };
        assert!(raw.as_ref().unwrap().contains("\\not{a}command"));
    }

    #[test]
    fn recovers_from_an_unterminated_environment() {
        // Normal mid-keystroke state: the closing line is not typed yet.
        let nodes = parse_latex("\\begin{itemize}\\item one");
        assert!(matches!(&nodes[0], Node::Environment { name, .. } if name == "itemize"));
        assert!(text_content(&nodes).contains("one"));
    }

    #[test]
    fn separates_cells_with_an_alignment_tab() {
        let node = &parse_latex("\\begin{tabular}{ll}a & b\\end{tabular}")[0];
        let Node::Environment { children, .. } = node else {
            panic!("expected an environment");
        };
        assert!(children.iter().any(|n| matches!(n, Node::AlignTab)));
    }

    #[test]
    fn keeps_an_escaped_ampersand_as_text() {
        // "AT&T" in a cell must not split the cell in two.
        let node = &parse_latex("\\begin{tabular}{l}AT\\&T\\end{tabular}")[0];
        let Node::Environment { children, .. } = node else {
            panic!("expected an environment");
        };
        assert!(!children.iter().any(|n| matches!(n, Node::AlignTab)));
        assert_eq!(text_content(children), "AT&T");
    }

    // ---- document splitting --------------------------------------------

    const DOC: &str = "\\documentclass{article}\n\\title{A Study}\n\\begin{document}\n\\maketitle\nBody text.\n\\end{document}";

    #[test]
    fn separates_preamble_from_body() {
        let (preamble, body) = split_document(DOC);
        assert!(text_content(&preamble).contains("A Study"));
        assert!(text_content(&body).contains("Body text."));
    }

    #[test]
    fn keeps_preamble_commands_out_of_the_body() {
        let (_, body) = split_document(DOC);
        assert!(!text_content(&body).contains("article"));
    }

    #[test]
    fn treats_a_fragment_with_no_begin_document_as_a_body() {
        let (preamble, body) = split_document("Just a paragraph.");
        assert!(preamble.is_empty());
        assert_eq!(text_content(&body), "Just a paragraph.");
    }

    #[test]
    fn handles_an_untyped_end_document() {
        let (_, body) = split_document("\\begin{document}\nHalf a doc");
        assert!(text_content(&body).contains("Half a doc"));
    }

    // ---- robustness ----------------------------------------------------

    #[test]
    fn does_not_panic_or_hang_on_malformed_input() {
        // Every one of these is a state the buffer passes through while being
        // typed, and the parser runs on each keystroke.
        for input in [
            "\\section{",
            "}",
            "$unclosed maths",
            "\\begin{itemize",
            "{{{{",
            "\\",
            "\\end{nothing}",
            "&&&",
            "\\begin{tabular}{l}",
            "%",
            "",
        ] {
            let _ = parse_latex(input);
        }
    }

    #[test]
    fn terminates_on_deeply_nested_groups() {
        let deep = format!("{}x{}", "{".repeat(200), "}".repeat(200));
        assert_eq!(text_content(&parse_latex(&deep)), "x");
    }

    #[test]
    fn serialises_to_the_shape_the_frontend_expects() {
        let json = serde_json::to_string(&Node::ParBreak).unwrap();
        assert_eq!(json, r#"{"type":"parbreak"}"#);

        let json = serde_json::to_string(&Node::Text { value: "hi".into() }).unwrap();
        assert_eq!(json, r#"{"type":"text","value":"hi"}"#);

        let json = serde_json::to_string(&Node::AlignTab).unwrap();
        assert_eq!(json, r#"{"type":"align-tab"}"#);
    }
}
