export const MAX_IGNORED_FOLDERS = 50;

/** The built-in ignores retain their existing behavior, including non-directory entries. */
export const BUILT_IN_IGNORES = new Set([".git", ".DS_Store"]);

/** An optional list of literal directory names. Reject paths and special directory names. */
export function folderIgnoreNames(value: unknown = []): string[] {
  if (!Array.isArray(value) || value.length > MAX_IGNORED_FOLDERS)
    throw new Error(`Enter up to ${MAX_IGNORED_FOLDERS} folder names.`);
  const names = new Set<string>();
  for (const name of value) {
    if (
      typeof name !== "string" ||
      !name ||
      name.length > 255 ||
      name === "." ||
      name === ".." ||
      /[\\/]/.test(name) ||
      [...name].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
    )
      throw new Error("Enter individual folder names, not paths.");
    if (!BUILT_IN_IGNORES.has(name)) names.add(name);
  }
  return [...names];
}

export function ignoresEntry(name: string, directory: boolean, names: ReadonlySet<string>) {
  return BUILT_IN_IGNORES.has(name) || (directory && names.has(name));
}

/** Ancestors are folders whenever the relative path names an entry inside them. */
export function ignoresAncestors(parts: string[], names: ReadonlySet<string>) {
  return parts.slice(0, -1).some((name) => ignoresEntry(name, true, names));
}
