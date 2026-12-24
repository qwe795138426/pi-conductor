import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { cleanupArtifacts, type ArtifactCleanupOptions, type ArtifactCleanupResult } from "./artifact-cleanup.ts";

export { cleanupArtifacts };
export type { ArtifactCleanupOptions, ArtifactCleanupResult };

// Only files written through the internal stores during this execution are eligible.
const active = new Map<string, Map<string, string>>();
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function trackIntermediate(root: string, file: string, text: string): void {
  const files = active.get(path.resolve(root));
  if (files) files.set(path.resolve(file), digest(text));
}

export function beginIntermediates(dir: string) {
  const root = path.resolve(dir);
  const files = new Map<string, string>();
  if (active.has(root)) return {close() {}, compact() {}};
  active.set(root, files);
  return {
    close() { active.delete(root); },
    compact() {
      if (!files.size) return;
      const archive = path.join(root, "intermediates.json.gz");
      const entries: Record<string, string> = Object.create(null);
      const originals: string[] = [];
      let total = 0;
      const eligible = (file: string) => {
        const relative = path.relative(root, file).split(path.sep).join("/");
        if (!/^(tasks\/[^/]+\/|sessions\/)[^/]+\.json$/.test(relative)) return;
        if (realpathSync(root) !== root || realpathSync(file) !== file) return;
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024) return;
        const text = readFileSync(file, "utf8");
        if (digest(text) === files.get(file)) return {relative, text};
      };
      try {
        for (const file of files.keys()) {
          const entry = eligible(file);
          if (!entry) continue;
          total += Buffer.byteLength(entry.text);
          if (total > 32 * 1024 * 1024) return;
          entries[entry.relative] = entry.text;
          originals.push(file);
        }
        if (!originals.length) return;
        const payload = JSON.stringify(entries);
        const fd = openSync(archive, "wx", 0o600);
        try {
          writeFileSync(fd, gzipSync(payload));
          fsyncSync(fd);
        } finally { closeSync(fd); }
        if (gunzipSync(readFileSync(archive)).toString() !== payload) return;
      } catch { return; } // Keep originals on any storage or verification failure.
      for (const file of originals) {
        try {
          if (!eligible(file)) continue;
          unlinkSync(file);
          rmdirSync(path.dirname(file)); // Never recursively remove unrelated files.
        } catch { /* Changed files and non-empty directories stay in place. */ }
      }
      try { rmdirSync(path.join(root, "tasks")); } catch { /* not empty */ }
    },
  };
}
