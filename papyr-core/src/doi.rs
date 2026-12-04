//! Finding a paper's DOI in the raw bytes of its PDF.
//!
//! A DOI is ASCII, so wherever a PDF stores it uncompressed — XMP metadata,
//! a link annotation's `/URI`, an uncompressed content stream — it appears
//! verbatim in the file. Reading it from there is a direct copy, immune to
//! the digit transposition a language model makes on long identifiers, which
//! is why document parsing prefers this over the model's answer.
//!
//! It finds nothing when the only copy is inside a compressed stream, and
//! the first DOI in byte order is usually but not always the paper's own:
//! objects are stored in file order, not page order. Both are why the model's
//! answer remains the fallback rather than being discarded.

/// Bytes that end a DOI when it is embedded in PDF syntax or markup.
fn ends_doi(byte: u8) -> bool {
    matches!(byte, b')' | b'<' | b'>' | b'"' | b'\'' | b'}' | b']')
        || byte.is_ascii_whitespace()
        || byte.is_ascii_control()
        // A DOI is ASCII. Anything above is the surrounding binary, not more
        // of the identifier.
        || !byte.is_ascii()
}

/// The first DOI in `bytes`, or `None`.
///
/// Matches `10.` + 4–9 digit registrant + `/` + suffix, and drops trailing
/// `.,;:` — sentence punctuation that follows a DOI in running text far more
/// often than it ends one.
pub fn find_doi(bytes: &[u8]) -> Option<String> {
    let mut i = 0;
    while i + 3 <= bytes.len() {
        if bytes[i] == b'1' && bytes[i + 1] == b'0' && bytes[i + 2] == b'.' {
            // "110.1234/x" is not a DOI starting at the second character.
            let preceded_by_digit = i > 0 && bytes[i - 1].is_ascii_digit();
            if !preceded_by_digit {
                if let Some(doi) = doi_at(&bytes[i..]) {
                    return Some(doi);
                }
            }
        }
        i += 1;
    }
    None
}

/// A DOI starting exactly at the beginning of `rest`, which begins `10.`.
fn doi_at(rest: &[u8]) -> Option<String> {
    let registrant = rest[3..].iter().take_while(|b| b.is_ascii_digit()).count();
    if !(4..=9).contains(&registrant) {
        return None;
    }
    let slash = 3 + registrant;
    if rest.get(slash) != Some(&b'/') {
        return None;
    }
    let suffix_len = rest[slash + 1..]
        .iter()
        .take_while(|&&b| !ends_doi(b))
        .count();
    let mut end = slash + 1 + suffix_len;
    while end > slash + 1 && matches!(rest[end - 1], b'.' | b',' | b';' | b':') {
        end -= 1;
    }
    if end == slash + 1 {
        return None;
    }
    // Every byte kept is ASCII, so this cannot fail.
    String::from_utf8(rest[..end].to_vec()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_a_doi_in_a_link_annotation() {
        let pdf = b"<< /Type /Annot /A << /URI (https://doi.org/10.1038/nature14539) >> >>";
        assert_eq!(find_doi(pdf).as_deref(), Some("10.1038/nature14539"));
    }

    #[test]
    fn finds_a_doi_in_xmp_metadata() {
        let pdf = b"<prism:doi>10.1145/3292500.3330701</prism:doi>";
        assert_eq!(find_doi(pdf).as_deref(), Some("10.1145/3292500.3330701"));
    }

    #[test]
    fn keeps_punctuation_inside_the_suffix() {
        // Real suffixes contain dots, dashes, slashes and parentheses-free
        // punctuation; only trailing sentence punctuation is dropped.
        let pdf = b"doi:10.1016/j.cell.2020.04.011, accessed";
        assert_eq!(find_doi(pdf).as_deref(), Some("10.1016/j.cell.2020.04.011"));
        let pdf = b"see 10.1093/bioinformatics/btab083.";
        assert_eq!(
            find_doi(pdf).as_deref(),
            Some("10.1093/bioinformatics/btab083")
        );
    }

    #[test]
    fn stops_at_markup_and_whitespace() {
        for (input, want) in [
            (&b"(10.1234/abc)"[..], "10.1234/abc"),
            (b"\"10.1234/abc\"", "10.1234/abc"),
            (b"<10.1234/abc>", "10.1234/abc"),
            (b"[10.1234/abc]", "10.1234/abc"),
            (b"{10.1234/abc}", "10.1234/abc"),
            (b"10.1234/abc def", "10.1234/abc"),
            (b"10.1234/abc\nnext", "10.1234/abc"),
        ] {
            assert_eq!(find_doi(input).as_deref(), Some(want), "{:?}", input);
        }
    }

    #[test]
    fn stops_at_binary_rather_than_reading_it_as_text() {
        let mut pdf = b"10.1234/abc".to_vec();
        pdf.extend_from_slice(&[0xE2, 0x80, 0x93, b'x']);
        assert_eq!(find_doi(&pdf).as_deref(), Some("10.1234/abc"));
    }

    #[test]
    fn returns_the_first_doi_in_byte_order() {
        let pdf = b"10.1000/first ... references ... 10.2000/second";
        assert_eq!(find_doi(pdf).as_deref(), Some("10.1000/first"));
    }

    #[test]
    fn requires_a_four_to_nine_digit_registrant() {
        assert_eq!(find_doi(b"10.123/abc"), None);
        assert_eq!(find_doi(b"10.1234567890/abc"), None);
        assert_eq!(
            find_doi(b"10.123456789/abc").as_deref(),
            Some("10.123456789/abc")
        );
    }

    #[test]
    fn requires_a_slash_and_a_suffix() {
        for input in [
            &b"10.1234"[..],
            b"10.1234 abc",
            b"10.1234/",
            b"10.1234/.",
            b"10.1234/)",
        ] {
            assert_eq!(find_doi(input), None, "{:?}", input);
        }
    }

    #[test]
    fn does_not_start_a_doi_inside_a_longer_number() {
        // A version string or page reference ending in "10." is not one.
        assert_eq!(find_doi(b"v110.1234/abc"), None);
        assert_eq!(
            find_doi(b"v110.1234/abc then 10.5555/real").as_deref(),
            Some("10.5555/real")
        );
    }

    #[test]
    fn skips_a_false_start_and_keeps_looking() {
        assert_eq!(
            find_doi(b"10.12 and 10.1234/ok").as_deref(),
            Some("10.1234/ok")
        );
    }

    #[test]
    fn finds_nothing_in_nothing() {
        assert_eq!(find_doi(b""), None);
        assert_eq!(find_doi(b"10"), None);
        assert_eq!(find_doi(b"%PDF-1.7 no identifiers here"), None);
    }
}
