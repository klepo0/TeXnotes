export interface RenderOptions {
  renderMath?: (tex: string, display: boolean, macros: Record<string, string>) => string;
  resolveImage?: (path: string) => string | null;
  today?: string;
  sourceMap?: boolean;
}
export interface RenderResult {
  html: string;
  title: string | null;
  labels: Record<string, unknown>;
  toc: { level: number; num: string; title: string; id: string }[];
  warnings: string[];
  unknownCommands: string[];
}
export interface TeXglass {
  render(source: string, options?: RenderOptions): RenderResult;
  stripComments(source: string): string;
  escapeHtml(s: string): string;
}
declare const texglass: TeXglass;
export default texglass;
