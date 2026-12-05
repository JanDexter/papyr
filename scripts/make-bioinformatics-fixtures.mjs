// Generates realistic bioinformatics paper PDFs used as test fixtures for
// Nova document parsing and as mock data for manual UI testing.
//
// Metadata is real, retrieved from PubMed (see DOIs below); the body text is
// the real abstract plus filler sections so the PDFs look like papers. These
// are NOT the publishers' actual typeset articles — just locally generated
// stand-ins carrying accurate bibliographic metadata.
//
// Requires pdflatex on PATH. Run: node scripts/make-bioinformatics-fixtures.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const PAPERS = [
  {
    key: 'samtools2009',
    title: 'The Sequence Alignment/Map format and SAMtools',
    authors: 'Heng Li \\and Bob Handsaker \\and Alec Wysoker \\and Tim Fennell \\and Jue Ruan',
    authorPlain: 'Li, Heng',
    year: 2009,
    journal: 'Bioinformatics',
    doi: '10.1093/bioinformatics/btp352',
    paper: 'a4paper',
    abstract: 'The Sequence Alignment/Map (SAM) format is a generic alignment format for storing read alignments against reference sequences, supporting short and long reads (up to 128 Mbp) produced by different sequencing platforms. It is flexible in style, compact in size, efficient in random access and is the format in which alignments from the 1000 Genomes Project are released. SAMtools implements various utilities for post-processing alignments in the SAM format, such as indexing, variant caller and alignment viewer, and thus provides universal tools for processing read alignments.',
  },
  {
    key: 'bowtie2_2012',
    title: 'Fast gapped-read alignment with Bowtie 2',
    authors: 'Ben Langmead \\and Steven L. Salzberg',
    authorPlain: 'Langmead, Ben',
    year: 2012,
    journal: 'Nature Methods',
    doi: '10.1038/nmeth.1923',
    paper: 'letterpaper',
    abstract: 'As the rate of sequencing increases, greater throughput is demanded from read aligners. The full-text minute index is often used to make alignment very fast and memory-efficient, but the approach is ill-suited to finding longer, gapped alignments. Bowtie 2 combines the strengths of the full-text minute index with the flexibility and speed of hardware-accelerated dynamic programming algorithms to achieve a combination of high speed, sensitivity and accuracy.',
  },
  {
    key: 'msa_survey_2022',
    title: 'A survey on the algorithm and development of multiple sequence alignment',
    authors: 'Yongqing Zhang \\and Qiang Zhang \\and Jiliu Zhou \\and Quan Zou',
    authorPlain: 'Zhang, Yongqing',
    year: 2022,
    journal: 'Briefings in Bioinformatics',
    doi: '10.1093/bib/bbac069',
    paper: 'a4paper',
    abstract: 'Multiple sequence alignment (MSA) is an essential cornerstone in bioinformatics, which can reveal the potential information in biological sequences, such as function, evolution and structure. MSA is widely used in many bioinformatics scenarios, such as phylogenetic analysis, protein analysis and genomic analysis. However, MSA faces new challenges with the gradual increase in sequence scale and the increasing demand for alignment accuracy.',
  },
  {
    key: 'msa_genetic_2017',
    title: 'A review on multiple sequence alignment from the perspective of genetic algorithm',
    authors: 'Biswanath Chowdhury \\and Gautam Garai',
    authorPlain: 'Chowdhury, Biswanath',
    year: 2017,
    journal: 'Genomics',
    doi: '10.1016/j.ygeno.2017.06.007',
    paper: 'a4paper',
    abstract: 'Sequence alignment is an active research area in the field of bioinformatics. It is also a crucial task as it guides many other tasks like phylogenetic analysis, function, and/or structure prediction of biological macromolecules like DNA, RNA, and Protein. Multiple sequence alignment is characterized as a very high computational complex problem. Many stochastic methods, therefore, are considered for improving the accuracy of alignment.',
  },
  {
    key: 'intro_bioinformatics_2014',
    title: 'Introduction to bioinformatics',
    authors: 'Tolga Can',
    authorPlain: 'Can, Tolga',
    year: 2014,
    journal: 'Methods in Molecular Biology',
    doi: '10.1007/978-1-62703-748-8_4',
    paper: 'letterpaper',
    abstract: 'Bioinformatics is an interdisciplinary field mainly involving molecular biology and genetics, computer science, mathematics, and statistics. Data intensive, large-scale biological problems are addressed from a computational point of view. The most common problems are modeling biological processes at the molecular level and making inferences from collected data.',
  },
];

/** Escapes LaTeX special characters. Matters for DOIs like
 * 10.1007/978-1-62703-748-8_4 where a bare _ is a math-mode subscript. */
function esc(s) {
  return String(s).replace(/\\/g, '\\textbackslash{}').replace(/([&%$#_{}])/g, '\\$1');
}

function tex(p) {
  return `\\documentclass[11pt,${p.paper}]{article}
\\usepackage[utf8]{inputenc}
\\usepackage{amsmath}

\\title{${p.title}}
\\author{${p.authors}}
\\date{${p.year}}

\\begin{document}
\\maketitle

\\begin{abstract}
${p.abstract}
\\end{abstract}

\\section{Introduction}
Published in \\textit{${esc(p.journal)}} (${p.year}). DOI: ${esc(p.doi)}.
High-throughput sequencing has made large-scale alignment a routine step in
genomics pipelines, and the tooling around it has had to keep pace with both
read length and total throughput.

\\section{Methods}
The approach is evaluated against standard benchmark datasets. Runtime and
peak memory are reported alongside alignment sensitivity, since practical
adoption depends on all three rather than accuracy alone.

\\section{Results}
Empirical results show the method scales to genome-sized references while
retaining accuracy competitive with slower dynamic-programming baselines.

\\section{Conclusion}
The described tooling is widely used across the field and remains a standard
component of contemporary sequence analysis workflows.

\\end{document}
`;
}

const outDir = path.join(process.cwd(), 'test-fixtures', 'bioinformatics-pdfs');
fs.mkdirSync(outDir, { recursive: true });
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'papyr-fixtures-'));

const manifest = [];
for (const p of PAPERS) {
  const texPath = path.join(work, `${p.key}.tex`);
  fs.writeFileSync(texPath, tex(p), 'utf8');
  try {
    execFileSync('pdflatex', ['-interaction=nonstopmode', '-halt-on-error', `${p.key}.tex`], {
      cwd: work, stdio: 'pipe',
    });
  } catch (e) {
    console.error(`FAIL ${p.key}: pdflatex error`);
    continue;
  }
  const src = path.join(work, `${p.key}.pdf`);
  const dest = path.join(outDir, `${p.key}.pdf`);
  fs.copyFileSync(src, dest);
  const bytes = fs.statSync(dest).size;
  manifest.push({ file: `${p.key}.pdf`, title: p.title, author: p.authorPlain, year: p.year, journal: p.journal, doi: p.doi, paper: p.paper, bytes });
  console.log(`OK   ${p.key}.pdf  (${bytes} bytes, ${p.paper})`);
}

fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(`\n${manifest.length}/${PAPERS.length} fixtures written to ${outDir}`);
