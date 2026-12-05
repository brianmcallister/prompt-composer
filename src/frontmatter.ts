/**
 * A deliberately small frontmatter parser: `key: value` and `key: [a, b]`.
 * Block metadata is tiny, so this avoids a YAML dependency.
 */
export interface Parsed {
  data: Record<string, string | string[]>;
  body: string;
}

export function parseFrontmatter(source: string): Parsed {
  const text = source.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "");
  if (!text.startsWith("---\n")) return { data: {}, body: text };
  const end = text.indexOf("\n---", 4);
  if (end === -1) throw new Error("Unclosed frontmatter: expected a closing --- line");
  const head = text.slice(4, end);
  const rest = text.slice(end + 4).replace(/^[^\n]*\n?/, "");
  const data: Record<string, string | string[]> = {};
  for (const raw of head.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) throw new Error(`Unreadable frontmatter line: ${raw}`);
    const [, key, value] = m;
    if (value.startsWith("[") && value.endsWith("]")) {
      data[key] = value
        .slice(1, -1)
        .split(",")
        .map((s) => unquote(s.trim()))
        .filter(Boolean);
    } else {
      data[key] = unquote(value);
    }
  }
  return { data, body: rest };
}

function unquote(s: string): string {
  return /^(['"]).*\1$/.test(s) ? s.slice(1, -1) : s;
}
