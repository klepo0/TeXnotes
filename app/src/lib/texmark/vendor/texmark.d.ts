export interface ConvertResult {
  latex: string;
  /** Line of the LaTeX output where source line 1 sits (1-based). */
  bodyLine: number;
  meta: Record<string, unknown>;
  sourceRange(start: number, end: number): [number, number];
  sourceOffset(n: number): number;
}
export interface TeXmark {
  convert(src: string, options?: { compact?: boolean; [k: string]: unknown }): ConvertResult;
  toLatex(src: string, options?: Record<string, unknown>): string;
  isTeXmarkFile(name: string): boolean;
  parseFrontMatter(src: string): Record<string, unknown>;
  VERSION: string;
}
declare const texmark: TeXmark;
export default texmark;
