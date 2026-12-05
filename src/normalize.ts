/**
 * Normalize block text so the rendered bytes depend only on meaning, not on
 * the editor that saved the file. Line endings, trailing spaces and blank
 * lines at the edges are classic silent cache invalidators.
 */
export function normalize(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

const VAR = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

export function varsIn(text: string): string[] {
  return [...new Set([...text.matchAll(VAR)].map((m) => m[1]))];
}

export function interpolate(text: string, values: Record<string, string>): string {
  return text.replace(VAR, (whole, name: string) => (name in values ? values[name] : whole));
}
