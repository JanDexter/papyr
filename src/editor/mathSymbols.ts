/**
 * Symbol palette for the math toolbar.
 *
 * `display` is what the button shows (a real Unicode glyph where one exists,
 * so the palette is readable without a math renderer). `latex` is the
 * command, and doubles as the button tooltip. `insert` overrides the text
 * actually written when it differs from `latex` — templates like \frac need
 * their braces — and `cursorOffset` parks the caret inside them.
 */
export interface MathSymbol {
  display: string;
  latex: string;
  insert?: string;
  cursorOffset?: number;
}

export interface MathGroup {
  name: string;
  symbols: MathSymbol[];
}

export const MATH_GROUPS: MathGroup[] = [
  {
    name: 'Greek',
    symbols: [
      { display: 'α', latex: '\\alpha' },
      { display: 'β', latex: '\\beta' },
      { display: 'γ', latex: '\\gamma' },
      { display: 'δ', latex: '\\delta' },
      { display: 'ε', latex: '\\epsilon' },
      { display: 'θ', latex: '\\theta' },
      { display: 'λ', latex: '\\lambda' },
      { display: 'μ', latex: '\\mu' },
      { display: 'π', latex: '\\pi' },
      { display: 'ρ', latex: '\\rho' },
      { display: 'σ', latex: '\\sigma' },
      { display: 'τ', latex: '\\tau' },
      { display: 'φ', latex: '\\phi' },
      { display: 'ω', latex: '\\omega' },
      { display: 'Γ', latex: '\\Gamma' },
      { display: 'Δ', latex: '\\Delta' },
      { display: 'Θ', latex: '\\Theta' },
      { display: 'Λ', latex: '\\Lambda' },
      { display: 'Σ', latex: '\\Sigma' },
      { display: 'Φ', latex: '\\Phi' },
      { display: 'Ψ', latex: '\\Psi' },
      { display: 'Ω', latex: '\\Omega' },
    ],
  },
  {
    name: 'Operators',
    symbols: [
      { display: '×', latex: '\\times' },
      { display: '÷', latex: '\\div' },
      { display: '±', latex: '\\pm' },
      { display: '∓', latex: '\\mp' },
      { display: '⋅', latex: '\\cdot' },
      { display: '∗', latex: '\\ast' },
      { display: '⊕', latex: '\\oplus' },
      { display: '⊗', latex: '\\otimes' },
      { display: '∪', latex: '\\cup' },
      { display: '∩', latex: '\\cap' },
      { display: '∖', latex: '\\setminus' },
      { display: '∘', latex: '\\circ' },
    ],
  },
  {
    name: 'Relations',
    symbols: [
      { display: '≤', latex: '\\leq' },
      { display: '≥', latex: '\\geq' },
      { display: '≠', latex: '\\neq' },
      { display: '≈', latex: '\\approx' },
      { display: '≡', latex: '\\equiv' },
      { display: '∼', latex: '\\sim' },
      { display: '∝', latex: '\\propto' },
      { display: '∈', latex: '\\in' },
      { display: '∉', latex: '\\notin' },
      { display: '⊂', latex: '\\subset' },
      { display: '⊆', latex: '\\subseteq' },
      { display: '≪', latex: '\\ll' },
    ],
  },
  {
    name: 'Arrows',
    symbols: [
      { display: '←', latex: '\\leftarrow' },
      { display: '→', latex: '\\rightarrow' },
      { display: '↔', latex: '\\leftrightarrow' },
      { display: '⇐', latex: '\\Leftarrow' },
      { display: '⇒', latex: '\\Rightarrow' },
      { display: '⇔', latex: '\\Leftrightarrow' },
      { display: '↦', latex: '\\mapsto' },
      { display: '↑', latex: '\\uparrow' },
      { display: '↓', latex: '\\downarrow' },
      { display: '⟶', latex: '\\longrightarrow' },
    ],
  },
  {
    name: 'Symbols',
    symbols: [
      { display: '∞', latex: '\\infty' },
      { display: '∂', latex: '\\partial' },
      { display: '∇', latex: '\\nabla' },
      { display: '∀', latex: '\\forall' },
      { display: '∃', latex: '\\exists' },
      { display: '¬', latex: '\\neg' },
      { display: '∅', latex: '\\emptyset' },
      { display: 'ℝ', latex: '\\mathbb{R}', insert: '\\mathbb{R} ' },
      { display: 'ℕ', latex: '\\mathbb{N}', insert: '\\mathbb{N} ' },
      { display: 'ℤ', latex: '\\mathbb{Z}', insert: '\\mathbb{Z} ' },
      { display: '…', latex: '\\dots' },
      { display: '∠', latex: '\\angle' },
    ],
  },
  {
    name: 'Structures',
    symbols: [
      { display: 'a⁄b', latex: '\\frac', insert: '\\frac{}{}', cursorOffset: 6 },
      { display: '√', latex: '\\sqrt', insert: '\\sqrt{}', cursorOffset: 6 },
      { display: 'xⁿ', latex: '^{}', insert: '^{}', cursorOffset: 2 },
      { display: 'xₙ', latex: '_{}', insert: '_{}', cursorOffset: 2 },
      { display: '∑', latex: '\\sum', insert: '\\sum_{i=1}^{n} ', cursorOffset: 15 },
      { display: '∏', latex: '\\prod', insert: '\\prod_{i=1}^{n} ', cursorOffset: 16 },
      { display: '∫', latex: '\\int', insert: '\\int_{a}^{b} ', cursorOffset: 13 },
      { display: 'lim', latex: '\\lim', insert: '\\lim_{n \\to \\infty} ', cursorOffset: 20 },
      { display: '(  )', latex: '\\left( \\right)', insert: '\\left(  \\right)', cursorOffset: 7 },
      { display: '[ ]', latex: 'matrix', insert: '\\begin{bmatrix}\n  a & b \\\\\n  c & d\n\\end{bmatrix}', cursorOffset: 18 },
      { display: 'cases', latex: 'cases', insert: '\\begin{cases}\n  a & x < 0 \\\\\n  b & x \\geq 0\n\\end{cases}', cursorOffset: 16 },
      { display: 'x̄', latex: '\\bar', insert: '\\bar{}', cursorOffset: 5 },
    ],
  },
];
