import { describe, it, expect } from 'vitest';
import { extractLocalPdfMetadata, findDoi, parsePdfCreationYear } from '../../lib/pdfMetadata';

describe('findDoi', () => {
  it('finds a DOI in a link annotation or XMP metadata', () => {
    expect(findDoi('<< /Type /Annot /A << /URI (https://doi.org/10.1038/nature14539) >> >>')).toBe('10.1038/nature14539');
    expect(findDoi('<prism:doi>10.1145/3292500.3330701</prism:doi>')).toBe('10.1145/3292500.3330701');
  });

  it('keeps internal dots while stripping trailing sentence punctuation', () => {
    expect(findDoi('doi:10.1016/j.cell.2020.04.011, accessed')).toBe('10.1016/j.cell.2020.04.011');
    expect(findDoi('see 10.1093/bioinformatics/btab083.')).toBe('10.1093/bioinformatics/btab083');
  });

  it('stops at markup, whitespace, and non-ASCII bytes', () => {
    const bytes = new Uint8Array([
      ...new TextEncoder().encode('10.1234/abc'),
      0xe2, 0x80, 0x93, 0x78,
    ]);
    expect(findDoi(bytes)).toBe('10.1234/abc');
    expect(findDoi('[10.1234/abc]')).toBe('10.1234/abc');
  });

  it('rejects invalid registrants or missing suffixes and skips false starts', () => {
    expect(findDoi('10.123/abc')).toBeNull();
    expect(findDoi('10.1234567890/abc')).toBeNull();
    expect(findDoi('v110.1234/abc')).toBeNull();
    expect(findDoi('10.12 and 10.1234/ok')).toBe('10.1234/ok');
    expect(findDoi('%PDF-1.7 no identifiers here')).toBeNull();
  });
});

describe('parsePdfCreationYear', () => {
  it('parses PDF Info date strings and ISO timestamps', () => {
    expect(parsePdfCreationYear('D:20230519101500Z')).toBe(2023);
    expect(parsePdfCreationYear('2021-11-04')).toBe(2021);
    expect(parsePdfCreationYear('2021')).toBe(2021);
    expect(parsePdfCreationYear('20230519101500Z')).toBe(2023);
    expect(parsePdfCreationYear("D:20240519101500+08'00'")).toBe(2024);
    expect(parsePdfCreationYear('2021-11-04T12:00:00Z')).toBe(2021);
    expect(parsePdfCreationYear('invalid')).toBeNull();
  });
});

describe('extractLocalPdfMetadata', () => {
  it('falls back cleanly to raw-byte DOI scanning when pdf.js cannot parse in tests', async () => {
    const raw = new TextEncoder().encode('%PDF-1.7\n<< /URI (https://doi.org/10.1109/TPAMI.2023.12345) >>');
    const parsed = await extractLocalPdfMetadata(raw);
    expect(parsed.doi).toBe('10.1109/TPAMI.2023.12345');
  });
});
