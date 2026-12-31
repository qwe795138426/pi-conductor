import type { ParsedTaskResultBlock } from "./goal/prompts.ts";

/** The segmented protocol has one leading control header. Everything in the
 * following fields is evidence, including examples of other task results. */
export function parseReaderResult(text: string): ParsedTaskResultBlock | undefined {
  const header = /^\s*TASK_RESULT[ \t]*:\s*status[ \t]*:\s*(done|partial|blocked|failed)(?=\s|$)/i.exec(text);
  if (!header) return;
  const status = header[1].toLowerCase() as ParsedTaskResultBlock["status"];
  const seen = new Set<string>();
  let field = "";
  let scalar = "";
  let indent = 0;
  const summary: string[] = [];
  for (const line of text.slice(header[0].length).split(/\r?\n/)) {
    if (!line.trim()) continue;
    // A block scalar may itself quote field names. Only dedentation ends it.
    const depth = line.length - line.trimStart().length;
    if (field === "summary" && scalar && depth > indent) {
      summary.push(line.trim());
      continue;
    }
    const key = /^[ \t]*(summary|changes|verification|remaining)[ \t]*:(.*)$/i.exec(line);
    if (key) {
      field = key[1].toLowerCase();
      if (seen.has(field)) return;
      seen.add(field);
      if (field === "summary") {
        indent = depth;
        const value = key[2].trim();
        if (/^[|>][-+]?$/.test(value)) scalar = value[0];
        else summary.push(value);
      }
    } else if (!field || field === "summary" || !/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
      // No second header/status, unrelated prose or mixed JSON envelope.
      return;
    }
  }
  return {status, summary: summary.join(scalar === ">" ? " " : "\n") || status};
}
