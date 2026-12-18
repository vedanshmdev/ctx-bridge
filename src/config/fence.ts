// Fenced-block editing for plain-text config files (config.toml, .git/info/exclude).
// We only ever touch the lines between our two markers, so install and uninstall are exact inverses:
// remove(apply(text)) === text for any text (including no trailing newline and CRLF files).

export const FENCE_START = "# >>> ctx-handover >>>";
export const FENCE_END = "# <<< ctx-handover <<<";
const NO_EOL = " no-eol"; // start-marker suffix: the original text had no final newline

export type Eol = "\n" | "\r\n";

export function detectEol(text: string): Eol {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

interface Located {
  start: number; // index of the first char of the start-marker line
  end: number; // index just past the end-marker line (incl. its newline)
  bodyStart: number; // first char after the start-marker line's newline
  bodyEnd: number; // first char of the end-marker line
  noEol: boolean;
}

function locate(text: string): Located | null {
  const s = /^# >>> ctx-handover >>>( no-eol)?[ \t]*\r?$/m.exec(text);
  if (!s) return null;
  const afterStart = text.indexOf("\n", s.index);
  if (afterStart === -1) return null; // start marker with nothing after it: malformed, leave alone
  const rest = text.slice(afterStart + 1);
  const e = /^# <<< ctx-handover <<<[ \t]*\r?$/m.exec(rest);
  if (!e) return null;
  const bodyEnd = afterStart + 1 + e.index;
  const endLineBreak = text.indexOf("\n", bodyEnd);
  return {
    start: s.index,
    end: endLineBreak === -1 ? text.length : endLineBreak + 1,
    bodyStart: afterStart + 1,
    bodyEnd,
    noEol: s[1] !== undefined,
  };
}

export function hasBlock(text: string): boolean {
  return locate(text) !== null;
}

/** The lines currently inside our block, or null if there is none. */
export function readBlockBody(text: string): string[] | null {
  const l = locate(text);
  return l ? text.slice(l.bodyStart, l.bodyEnd).split(/\r?\n/).filter((_, i, a) => i < a.length - (a.at(-1) === "" ? 1 : 0)) : null;
}

/** Insert our block at the end, or replace the body of an existing one. `changed` is false when nothing differs. */
export function applyBlock(text: string, body: string[]): { text: string; changed: boolean } {
  const eol = detectEol(text);
  const bodyText = body.map((l) => l + eol).join("");

  const found = locate(text);
  if (found) {
    const next = text.slice(0, found.bodyStart) + bodyText + text.slice(found.bodyEnd);
    return { text: next, changed: next !== text };
  }

  const endsWithEol = text === "" || text.endsWith("\n");
  const start = FENCE_START + (endsWithEol ? "" : NO_EOL);
  const separator = text === "" ? "" : endsWithEol ? eol : eol + eol;
  return { text: `${text}${separator}${start}${eol}${bodyText}${FENCE_END}${eol}`, changed: true };
}

/** Remove our block and exactly the separator that applyBlock added. */
export function removeBlock(text: string): { text: string; removed: boolean } {
  const l = locate(text);
  if (!l) return { text, removed: false };
  let before = text.slice(0, l.start);
  const after = text.slice(l.end);
  const strip = (n: number) => {
    for (let i = 0; i < n; i++) before = before.replace(/(\r?\n)$/, "");
  };
  if (before !== "") strip(l.noEol ? 2 : 1);
  return { text: before + after, removed: true };
}
