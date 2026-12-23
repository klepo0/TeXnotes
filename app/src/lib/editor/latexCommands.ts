// What the LaTeX autocomplete offers: commands after `\`, environments
// after `\begin{`. Every maths command here is one KaTeX draws
// (latexCompletion.test.ts renders each), and every prose command is one the
// TeXmark renderer reads (texmark/render.ts).

export interface LatexCommand {
  /** Without the backslash: "frac". */
  name: string;
  /** What follows the name, `${}` for each place to fill: "{${}}{${}}". */
  args: string;
  /** "maths" or "text": where the command works. */
  where: "maths" | "text";
}

const words = (s: string) => s.trim().split(/\s+/);

/** Maths commands that take no argument. */
const MATH_SYMBOLS = words(`
  alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi
  pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega
  Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega
  pm mp times div cdot ast star circ bullet oplus ominus otimes oslash odot cup cap sqcup sqcap
  vee wedge setminus wr diamond triangleleft triangleright bigtriangleup bigtriangledown amalg
  dagger ddagger uplus ltimes rtimes
  leq geq le ge neq ne equiv sim simeq approx cong propto prec succ preceq succeq ll gg
  subset supset subseteq supseteq subsetneq supsetneq sqsubseteq sqsupseteq in ni notin
  perp parallel mid nmid vdash dashv models asymp doteq leqslant geqslant lesssim gtrsim
  coloneqq lhd rhd unlhd unrhd
  to gets leftarrow rightarrow Leftarrow Rightarrow leftrightarrow Leftrightarrow
  longrightarrow longleftarrow Longrightarrow Longleftarrow longleftrightarrow Longleftrightarrow
  mapsto longmapsto hookrightarrow hookleftarrow uparrow downarrow Uparrow Downarrow updownarrow
  nearrow searrow swarrow nwarrow rightharpoonup leftharpoonup rightleftharpoons
  iff implies impliedby twoheadrightarrow rightrightarrows leftrightarrows rightsquigarrow
  infty partial nabla forall exists nexists emptyset varnothing neg lnot top bot angle
  triangle Box ell hbar Re Im wp aleph beth prime backslash
  ldots cdots vdots ddots dots surd flat sharp natural checkmark
  clubsuit heartsuit spadesuit diamondsuit
  sum prod coprod int iint iiint oint bigcup bigcap bigoplus bigotimes bigodot biguplus
  bigvee bigwedge bigsqcup
  sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth log ln lg exp
  lim liminf limsup sup inf max min det dim ker deg arg gcd hom Pr
  langle rangle lfloor rfloor lceil rceil lvert rvert lVert rVert vert Vert lbrace rbrace
  left right big Big bigg Bigg bigl bigr Bigl Bigr
  displaystyle textstyle scriptstyle limits nolimits bmod colon
  quad qquad nonumber notag
`);

/** Maths commands with arguments. */
const MATH_WITH_ARGS: Record<string, string> = {
  frac: "{${}}{${}}",
  dfrac: "{${}}{${}}",
  tfrac: "{${}}{${}}",
  cfrac: "{${}}{${}}",
  binom: "{${}}{${}}",
  dbinom: "{${}}{${}}",
  tbinom: "{${}}{${}}",
  sqrt: "{${}}",
  hat: "{${}}",
  widehat: "{${}}",
  bar: "{${}}",
  overline: "{${}}",
  underline: "{${}}",
  tilde: "{${}}",
  widetilde: "{${}}",
  vec: "{${}}",
  dot: "{${}}",
  ddot: "{${}}",
  check: "{${}}",
  breve: "{${}}",
  acute: "{${}}",
  grave: "{${}}",
  mathring: "{${}}",
  overbrace: "{${}}^{${}}",
  underbrace: "{${}}_{${}}",
  overrightarrow: "{${}}",
  overleftarrow: "{${}}",
  mathbb: "{${}}",
  mathcal: "{${}}",
  mathfrak: "{${}}",
  mathscr: "{${}}",
  mathrm: "{${}}",
  mathbf: "{${}}",
  mathit: "{${}}",
  mathsf: "{${}}",
  mathtt: "{${}}",
  boldsymbol: "{${}}",
  bm: "{${}}",
  operatorname: "{${}}",
  stackrel: "{${}}{${}}",
  overset: "{${}}{${}}",
  underset: "{${}}{${}}",
  xrightarrow: "{${}}",
  xleftarrow: "{${}}",
  pmod: "{${}}",
  tag: "{${}}",
  phantom: "{${}}",
  hphantom: "{${}}",
  vphantom: "{${}}",
  boxed: "{${}}",
  cancel: "{${}}",
  substack: "{${}}",
  mathop: "{${}}",
  color: "{${}}{${}}",
  textcolor: "{${}}{${}}",
};

/** Prose commands the TeXmark renderer reads. `text` works in maths too. */
const TEXT_WITH_ARGS: Record<string, string> = {
  emph: "{${}}",
  textbf: "{${}}",
  textit: "{${}}",
  textsc: "{${}}",
  texttt: "{${}}",
  textsf: "{${}}",
  textrm: "{${}}",
  text: "{${}}",
  footnote: "{${}}",
  url: "{${}}",
  href: "{${}}{${}}",
  label: "{${}}",
  ref: "{${}}",
  eqref: "{${}}",
  cref: "{${}}",
  Cref: "{${}}",
  autoref: "{${}}",
  pageref: "{${}}",
  cite: "{${}}",
  citep: "{${}}",
  citet: "{${}}",
  begin: "{${}}",
  end: "{${}}",
};

export const LATEX_COMMANDS: LatexCommand[] = [
  ...MATH_SYMBOLS.map((name) => ({ name, args: "", where: "maths" as const })),
  ...Object.entries(MATH_WITH_ARGS).map(([name, args]) => ({ name, args, where: "maths" as const })),
  ...Object.entries(TEXT_WITH_ARGS).map(([name, args]) => ({ name, args, where: "text" as const })),
];

export interface LatexEnvironment {
  name: string;
  /** After `\begin{name}`: "{${}}" for alignat's column count. */
  args?: string;
  /** Shown beside the name. */
  detail: string;
}

const env = (names: string, detail: string): LatexEnvironment[] => words(names).map((name) => ({ name, detail }));

/** Environments TeXmark draws, besides the theorem kinds (from texmark/render.ts KINDS). */
export const LATEX_ENVIRONMENTS: LatexEnvironment[] = [
  ...env("equation equation* align align* gather gather* multline multline* flalign flalign*", "display maths"),
  { name: "alignat", args: "{${}}", detail: "display maths" },
  { name: "alignat*", args: "{${}}", detail: "display maths" },
  ...env("matrix pmatrix bmatrix Bmatrix vmatrix Vmatrix smallmatrix cases dcases rcases aligned gathered split", "inside maths"),
  { name: "array", args: "{${}}", detail: "inside maths" },
  ...env("abstract center quote quotation flushleft flushright verse", "prose"),
];
