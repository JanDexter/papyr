//! BibTeX parsing and generation.
//!
//! Three callers need this. Cite completion offers keys from the project's own
//! .bib files, which are the keys that will actually resolve at compile time.
//! The highlight-to-citation flow appends an entry for a paper in the library
//! without disturbing what is already in the file. And the `ai` Lambda formats
//! entries from parsed document metadata.
//!
//! Deliberately forgiving throughout: this runs against a buffer the user is
//! actively typing into, so a malformed entry is skipped rather than aborting
//! the parse.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct BibEntry {
    pub key: String,
    /// Entry type, lower-cased: `article`, `book`, `inproceedings`.
    #[serde(rename = "type")]
    pub entry_type: String,
    /// Field names lower-cased, values with one layer of delimiters removed.
    pub fields: HashMap<String, String>,
}

/// Metadata for a new entry. Absent fields are omitted from the output rather
/// than written empty.
#[derive(Debug, Clone, Default)]
pub struct NewEntry {
    pub key: String,
    pub entry_type: Option<String>,
    pub title: Option<String>,
    pub author: Option<String>,
    pub year: Option<String>,
    pub journal: Option<String>,
    pub doi: Option<String>,
    pub url: Option<String>,
}

/// Entry types that carry no cite key and are skipped.
const NON_ENTRY_TYPES: [&str; 3] = ["string", "preamble", "comment"];

/// The byte index just past the group opened at `open`, tolerating the
/// unbalanced tail of a file being edited by returning the end of input.
fn group_end(bytes: &[u8], open: usize) -> usize {
    let opener = bytes[open];
    let closer = if opener == b'(' { b')' } else { b'}' };
    let mut depth = 0usize;
    let mut i = open;

    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'\\' {
            i += 2;
            continue;
        }
        if ch == opener {
            depth += 1;
        } else if ch == closer {
            depth -= 1;
            if depth == 0 {
                return i;
            }
        }
        i += 1;
    }

    bytes.len()
}

/// Strips one layer of `{}` or `""` delimiters from a field value.
fn unwrap_value(value: &str) -> String {
    let t = value.trim().trim_end_matches(',').trim();
    let bytes = t.as_bytes();
    if bytes.len() >= 2
        && ((bytes[0] == b'{' && bytes[bytes.len() - 1] == b'}')
            || (bytes[0] == b'"' && bytes[bytes.len() - 1] == b'"'))
    {
        return t[1..t.len() - 1].trim().to_string();
    }
    t.to_string()
}

/// Splits an entry body into `field = value` pairs at top-level commas.
fn parse_fields(body: &str) -> HashMap<String, String> {
    let mut fields = HashMap::new();
    let bytes = body.as_bytes();
    let mut depth = 0i32;
    let mut start = 0usize;
    let mut parts: Vec<&str> = Vec::new();

    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 1,
            b'{' => depth += 1,
            b'}' => depth -= 1,
            b',' if depth == 0 => {
                parts.push(&body[start..i]);
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    parts.push(&body[start..]);

    for part in parts {
        let Some(eq) = part.find('=') else { continue };
        let name = part[..eq].trim().to_lowercase();
        if name.is_empty() {
            continue;
        }
        fields.insert(name, unwrap_value(&part[eq + 1..]));
    }

    fields
}

/// Reads an entry header `@type{key` starting at `at`, returning the type,
/// the key, and the index of the opening brace.
fn parse_header(src: &str, at: usize) -> Option<(String, String, usize)> {
    let rest = &src[at + 1..];
    let type_len = rest.find(|c: char| !c.is_alphanumeric())?;
    let entry_type = rest[..type_len].to_lowercase();
    if entry_type.is_empty() {
        return None;
    }

    let open_rel = rest[type_len..].find(['{', '('])?;
    // Only whitespace may sit between the type and its brace.
    if !rest[type_len..type_len + open_rel].trim().is_empty() {
        return None;
    }
    let open = at + 1 + type_len + open_rel;

    let after = &src[open + 1..];
    let key_len = after
        .find(|c: char| c == ',' || c == '}' || c == '{' || c.is_whitespace())
        .unwrap_or(after.len());
    let key = after[..key_len].trim().to_string();

    Some((entry_type, key, open))
}

/// Parses the entries of a .bib file.
///
/// `@string`, `@preamble` and malformed entries are skipped rather than
/// aborting, because this runs against a buffer the user is typing into.
pub fn parse_bib(src: &str) -> Vec<BibEntry> {
    let mut entries = Vec::new();
    let bytes = src.as_bytes();
    let mut i = 0usize;

    while i < src.len() {
        if bytes[i] != b'@' || !src.is_char_boundary(i) {
            i += 1;
            continue;
        }

        let Some((entry_type, key, open)) = parse_header(src, i) else {
            i += 1;
            continue;
        };

        let close = group_end(bytes, open);
        if NON_ENTRY_TYPES.contains(&entry_type.as_str()) || key.is_empty() {
            i = close.max(i + 1);
            continue;
        }

        let inner = &src[open + 1..close];
        let fields = match inner.find(',') {
            Some(comma) => parse_fields(&inner[comma + 1..]),
            None => HashMap::new(),
        };

        entries.push(BibEntry { key, entry_type, fields });
        i = close.max(i + 1);
    }

    entries
}

/// Just the cite keys, in file order, de-duplicated.
pub fn parse_bib_keys(src: &str) -> Vec<String> {
    let mut keys: Vec<String> = Vec::new();
    for entry in parse_bib(src) {
        if !keys.contains(&entry.key) {
            keys.push(entry.key);
        }
    }
    keys
}

/// The surname of the first author or editor.
fn first_surname(entry: &BibEntry) -> String {
    let names = entry
        .fields
        .get("author")
        .or_else(|| entry.fields.get("editor"))
        .cloned()
        .unwrap_or_default();

    let first = names.split(" and ").next().unwrap_or("").trim().to_string();
    if let Some(comma) = first.find(',') {
        first[..comma].trim().to_string()
    } else {
        first.split_whitespace().last().unwrap_or("").to_string()
    }
}

/// A short "Author, Year" label for a completion dropdown.
pub fn entry_label(entry: &BibEntry) -> String {
    let surname = first_surname(entry);
    let year = entry
        .fields
        .get("year")
        .cloned()
        .or_else(|| entry.fields.get("date").map(|d| d.chars().take(4).collect()))
        .unwrap_or_default();

    let parts: Vec<&str> = [surname.as_str(), year.as_str()]
        .into_iter()
        .filter(|p| !p.is_empty())
        .collect();

    if parts.is_empty() {
        entry.entry_type.clone()
    } else {
        parts.join(", ")
    }
}

/// Whether a value is worth writing into a .bib file.
///
/// Documents imported without metadata carry year 0 and author "Unknown".
/// Emitting those produces a bibliography that is visibly wrong.
fn is_meaningful(value: &str) -> bool {
    let t = value.trim();
    !t.is_empty() && t != "0" && !t.eq_ignore_ascii_case("unknown")
}

/// Escapes the characters that would otherwise break a field value.
fn escape_field(value: &str) -> String {
    value.replace(['{', '}'], "").replace('\\', "\\\\")
}

/// Renders a BibTeX entry, emitting only fields that have a value.
pub fn format_entry(input: &NewEntry) -> String {
    let mut pairs: Vec<(&str, String)> = Vec::new();
    let mut push = |name: &'static str, value: &Option<String>| {
        if let Some(v) = value {
            if is_meaningful(v) {
                pairs.push((name, escape_field(v)));
            }
        }
    };

    push("title", &input.title);
    push("author", &input.author);
    push("year", &input.year);
    push("journal", &input.journal);
    push("doi", &input.doi);
    push("url", &input.url);

    let width = pairs.iter().map(|(n, _)| n.len()).max().unwrap_or(0);
    let body = pairs
        .iter()
        .map(|(name, value)| format!("  {:<width$} = {{{}}}", name, value, width = width))
        .collect::<Vec<_>>()
        .join(",\n");

    format!(
        "@{}{{{},\n{}\n}}",
        input.entry_type.as_deref().unwrap_or("article"),
        input.key,
        body
    )
}

/// Appends `entry` to a .bib file unless `key` is already defined there.
///
/// Returns the new contents and whether anything changed, so the caller can
/// skip a needless write — and, under collaboration, a needless broadcast.
pub fn upsert_entry(bib: &str, key: &str, entry: &str) -> (String, bool) {
    if parse_bib_keys(bib).iter().any(|k| k == key) {
        return (bib.to_string(), false);
    }

    let separator = if bib.trim().is_empty() {
        ""
    } else if bib.ends_with('\n') {
        "\n"
    } else {
        "\n\n"
    };

    (format!("{}{}{}\n", bib, separator, entry), true)
}

/// Derives a cite key: `surnameYearword`, the convention most reference
/// managers produce, de-collided against `taken`.
pub fn suggest_cite_key(author: &str, year: &str, title: &str, taken: &[String]) -> String {
    let first = author
        .split(" and ")
        .next()
        .unwrap_or("")
        .split([',', ';'])
        .next()
        .unwrap_or("")
        .trim()
        .to_string();

    let surname = if first.contains(' ') {
        first.split_whitespace().last().unwrap_or("").to_string()
    } else {
        first
    };

    let year_part: String = year
        .chars()
        .collect::<Vec<_>>()
        .windows(4)
        .find(|w| w.iter().all(|c| c.is_ascii_digit()))
        .map(|w| w.iter().collect())
        .unwrap_or_default();

    let word = title
        .split_whitespace()
        .find(|w| w.chars().filter(|c| c.is_alphanumeric()).count() > 3)
        .unwrap_or("");

    let keep = |s: &str| -> String {
        s.chars().filter(|c| c.is_ascii_alphanumeric()).collect()
    };

    let base = format!("{}{}{}", keep(&surname), keep(&year_part), keep(word)).to_lowercase();
    let base = if base.is_empty() { "ref".to_string() } else { base };

    if !taken.contains(&base) {
        return base;
    }
    for n in 2.. {
        let candidate = format!("{}{}", base, n);
        if !taken.contains(&candidate) {
            return candidate;
        }
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"
@article{knuth1984,
  title   = {Literate Programming},
  author  = {Knuth, Donald E.},
  year    = {1984},
  journal = {The Computer Journal}
}

@book{lamport1994,
  title  = {LaTeX: A Document Preparation System},
  author = {Lamport, Leslie},
  year   = {1994}
}
"#;

    // ---- parsing -------------------------------------------------------

    #[test]
    fn reads_entries_with_type_key_and_fields() {
        let entries = parse_bib(SAMPLE);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].key, "knuth1984");
        assert_eq!(entries[0].entry_type, "article");
        assert_eq!(entries[0].fields["title"], "Literate Programming");
        assert_eq!(entries[1].entry_type, "book");
    }

    #[test]
    fn lower_cases_field_names_so_lookups_are_stable() {
        let entries = parse_bib("@article{a, TITLE = {X}, Year = {2020}}");
        assert_eq!(entries[0].fields["title"], "X");
        assert_eq!(entries[0].fields["year"], "2020");
    }

    #[test]
    fn handles_a_comma_inside_a_braced_value() {
        let entries = parse_bib("@article{a, author = {Smith, John and Doe, Jane}, year = {2020}}");
        assert_eq!(entries[0].fields["author"], "Smith, John and Doe, Jane");
    }

    #[test]
    fn accepts_quoted_values() {
        let entries = parse_bib(r#"@article{a, title = "Quoted"}"#);
        assert_eq!(entries[0].fields["title"], "Quoted");
    }

    #[test]
    fn skips_string_preamble_and_comment() {
        let src = "@string{acm = {ACM}}\n@preamble{\"x\"}\n@article{real, title = {T}}";
        assert_eq!(parse_bib_keys(src), vec!["real"]);
    }

    #[test]
    fn reads_an_entry_with_no_fields() {
        // Reference managers emit these. Requiring the trailing comma made
        // such keys invisible to cite completion.
        assert_eq!(parse_bib_keys("@article{smith2020}"), vec!["smith2020"]);
    }

    #[test]
    fn survives_an_empty_or_malformed_file() {
        assert!(parse_bib("").is_empty());
        assert!(parse_bib("@article{").is_empty());
        assert!(parse_bib("@article{a, title = {unclosed").len() <= 1);
    }

    #[test]
    fn de_duplicates_repeated_keys() {
        assert_eq!(parse_bib_keys("@article{a}\n@book{a}\n@misc{b}"), vec!["a", "b"]);
    }

    // ---- labels --------------------------------------------------------

    #[test]
    fn labels_show_surname_and_year() {
        assert_eq!(entry_label(&parse_bib(SAMPLE)[0]), "Knuth, 1984");
    }

    #[test]
    fn labels_take_the_first_of_several_authors() {
        let entries = parse_bib("@article{a, author = {Smith, J and Doe, A}, year = {2001}}");
        assert_eq!(entry_label(&entries[0]), "Smith, 2001");
    }

    #[test]
    fn labels_handle_an_unreversed_name() {
        let entries = parse_bib("@article{a, author = {Donald Knuth}, year = {1984}}");
        assert_eq!(entry_label(&entries[0]), "Knuth, 1984");
    }

    #[test]
    fn labels_fall_back_to_the_entry_type() {
        assert_eq!(entry_label(&parse_bib("@misc{a, note = {x}}")[0]), "misc");
    }

    // ---- formatting ----------------------------------------------------

    #[test]
    fn emits_only_fields_that_have_values() {
        let out = format_entry(&NewEntry {
            key: "k".into(),
            title: Some("T".into()),
            author: Some("A".into()),
            ..Default::default()
        });
        assert!(out.contains("title"));
        assert!(out.contains("author"));
        assert!(!out.contains("journal"));
    }

    #[test]
    fn omits_placeholder_metadata() {
        // Documents imported without metadata carry year 0 and author
        // "Unknown"; writing those into a .bib produces a visibly broken
        // bibliography.
        let out = format_entry(&NewEntry {
            key: "k".into(),
            title: Some("T".into()),
            author: Some("Unknown".into()),
            year: Some("0".into()),
            ..Default::default()
        });
        assert!(!out.contains("Unknown"));
        assert!(!out.contains("year"));
    }

    #[test]
    fn formatted_entries_round_trip_through_the_parser() {
        let out = format_entry(&NewEntry {
            key: "smith2020".into(),
            title: Some("A Study".into()),
            author: Some("Smith, J".into()),
            year: Some("2020".into()),
            ..Default::default()
        });
        let parsed = parse_bib(&out);
        assert_eq!(parsed[0].key, "smith2020");
        assert_eq!(parsed[0].fields["title"], "A Study");
        assert_eq!(parsed[0].fields["year"], "2020");
    }

    #[test]
    fn strips_braces_that_would_unbalance_the_entry() {
        let out = format_entry(&NewEntry {
            key: "k".into(),
            title: Some("Broken } title".into()),
            ..Default::default()
        });
        assert_eq!(parse_bib(&out)[0].fields["title"], "Broken  title");
    }

    // ---- upsert --------------------------------------------------------

    #[test]
    fn appends_an_entry_that_is_not_present() {
        let (content, added) = upsert_entry(SAMPLE, "new2024", "@article{new2024, title = {N}}");
        assert!(added);
        assert!(parse_bib_keys(&content).contains(&"new2024".to_string()));
    }

    #[test]
    fn leaves_the_file_untouched_when_the_key_exists() {
        let (content, added) =
            upsert_entry(SAMPLE, "knuth1984", "@article{knuth1984, title = {Different}}");
        assert!(!added);
        assert_eq!(content, SAMPLE);
    }

    #[test]
    fn appends_to_an_empty_file() {
        let (content, added) = upsert_entry("", "a", "@article{a}");
        assert!(added);
        assert_eq!(content.trim(), "@article{a}");
    }

    #[test]
    fn preserves_existing_entries_when_appending() {
        let (content, _) = upsert_entry(SAMPLE, "new", "@article{new, title = {N}}");
        assert_eq!(parse_bib_keys(&content), vec!["knuth1984", "lamport1994", "new"]);
    }

    // ---- cite keys -----------------------------------------------------

    #[test]
    fn builds_surname_year_word() {
        assert_eq!(
            suggest_cite_key("Knuth, Donald E.", "1984", "Literate Programming", &[]),
            "knuth1984literate"
        );
    }

    #[test]
    fn handles_an_unreversed_name() {
        assert_eq!(
            suggest_cite_key("Donald Knuth", "1984", "Literate Programming", &[]),
            "knuth1984literate"
        );
    }

    #[test]
    fn takes_only_the_first_of_several_authors() {
        assert_eq!(
            suggest_cite_key("Smith, J and Doe, A", "2001", "Results", &[]),
            "smith2001results"
        );
    }

    #[test]
    fn skips_short_title_words() {
        assert_eq!(suggest_cite_key("Smith", "2001", "On The Big Idea", &[]), "smith2001idea");
    }

    #[test]
    fn suffixes_to_avoid_a_collision() {
        let taken = vec!["smith2001results".to_string()];
        assert_eq!(
            suggest_cite_key("Smith", "2001", "Results", &taken),
            "smith2001results2"
        );

        let taken = vec!["smith2001results".to_string(), "smith2001results2".to_string()];
        assert_eq!(
            suggest_cite_key("Smith", "2001", "Results", &taken),
            "smith2001results3"
        );
    }

    #[test]
    fn falls_back_to_a_usable_key_with_no_metadata() {
        assert_eq!(suggest_cite_key("", "", "", &[]), "ref");
    }

    #[test]
    fn produces_keys_bibtex_accepts() {
        let key = suggest_cite_key("Müller-Schmidt, Ана", "2020", "Étude: a \"study\"", &[]);
        assert!(key.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()));
        assert!(!key.is_empty());
    }
}
