import type { Range } from "../../../engine";

/** One occurrence of the find query: the line it is on, and its character range in that line. */
export interface FindMatch extends Range {
  line: number;
}

/**
 * Literal occurrences of `query` in one line, case-insensitive, non-overlapping. Empty
 * queries match nothing: an empty find field means no search, not a match everywhere.
 */
export function findOccurrences(line: string, query: string): Range[] {
  if (query === "") return [];
  const haystack = line.toLowerCase();
  const needle = query.toLowerCase();
  const out: Range[] = [];
  let from = 0;
  while (true) {
    const start = haystack.indexOf(needle, from);
    if (start < 0) return out;
    out.push({ start, end: start + needle.length });
    from = start + needle.length;
  }
}

/** Every occurrence of `query` in `lines`, in document order. */
export function findMatches(lines: readonly string[], query: string): FindMatch[] {
  if (query === "") return [];
  const out: FindMatch[] = [];
  lines.forEach((line, i) => {
    for (const r of findOccurrences(line, query)) out.push({ line: i, ...r });
  });
  return out;
}
