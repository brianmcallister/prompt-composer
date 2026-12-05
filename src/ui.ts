/** Tiny terminal styling. Respects NO_COLOR and non-TTY output. */
const on = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (open: string) => (s: string) => (on ? `\x1b[${open}m${s}\x1b[0m` : s);

export const c = {
  bold: wrap("1"),
  dim: wrap("2"),
  red: wrap("31"),
  green: wrap("32"),
  yellow: wrap("33"),
  cyan: wrap("36"),
  kind: {
    role: wrap("38;5;45"),
    policy: wrap("38;5;205"),
    format: wrap("38;5;141"),
    facts: wrap("38;5;220"),
    task: wrap("38;5;208"),
  } as Record<string, (s: string) => string>,
};

export const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - s.length));
