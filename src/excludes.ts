function parseExcludes(raw: string): string[] {
  return raw
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("#"));
}

function isExcluded(path: string, rules: string[], configDir: string): boolean {
  // Never touch the vault config folder (usually .obsidian, but user-configurable)
  // or any hidden file/folder (.trash, .git ...) on either side.
  if (configDir && (path === configDir || path.startsWith(configDir + "/"))) return true;
  if (path.split("/").some((seg) => seg.startsWith("."))) return true;
  const name = path.split("/").pop() ?? path;
  return rules.some((r) => {
    if (r.startsWith("*.")) return path.toLowerCase().endsWith(r.slice(1).toLowerCase());
    if (r.endsWith("/")) return path.startsWith(r);
    return path === r || name === r || path.startsWith(r + "/");
  });
}

export function excludeFilter(raw: string, configDir: string) {
  const rules = [...new Set(parseExcludes(raw))].sort();
  const prefixes = rules.filter((rule) => !rule.startsWith("*."))
    .map((rule) => rule.endsWith("/") ? rule : rule + "/");
  return {
    key: JSON.stringify([configDir, rules]),
    path: (path: string) => isExcluded(path, rules, configDir),
    // A basename or extension match need not exclude a directory's contents.
    subtree: (path: string) => {
      const prefix = path + "/";
      return (!!configDir && prefix.startsWith(configDir + "/")) ||
        path.split("/").some((segment) => segment.startsWith(".")) ||
        prefixes.some((rule) => prefix.startsWith(rule));
    },
  };
}
