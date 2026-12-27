// Every store that scopes its key to a profile must be in the delete
// inventory, or deleting the default wallet would leave it behind.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEVICE_WIDE_ADOPTED_KEYS, PROFILE_SIDE_KEYS, PROFILE_SIDE_PREFIXES, WALLET_ENVELOPE_BASE } from "./profiles";

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\./.test(name)) out.push(p);
  }
  return out;
}

describe("profile-scoped storage inventory", () => {
  it("names every base key that passes through scopedKey", () => {
    const known = new Set([WALLET_ENVELOPE_BASE, ...PROFILE_SIDE_KEYS, ...DEVICE_WIDE_ADOPTED_KEYS]);
    const missing: string[] = [];
    for (const file of walk(join(process.cwd(), "src"))) {
      const src = readFileSync(file, "utf8");
      if (!src.includes("scopedKey(") || file.endsWith("profiles.ts")) continue;
      // Every argument handed to scopedKey resolves to string constants in the same file.
      const constant = (name: string): string | null => {
        const c = src.match(new RegExp(`const ${name}\\s*=\\s*(?:"([^"]+)"|\`([^\`$]+)\`)`));
        return c ? (c[1] ?? c[2] ?? null) : null;
      };
      for (const m of src.matchAll(/scopedKey\(/g)) {
        const start = m.index! + m[0].length;
        const arg = src.slice(start, src.indexOf(")", start));
        const bases: string[] = [];
        // String literals that are keys, not comparison operands such as scope === "desktop".
        for (const lit of arg.matchAll(/"([^"]+)"/g)) {
          if (/[=!]==?$/.test(arg.slice(0, lit.index!).trimEnd())) continue;
          bases.push(lit[1]!);
        }
        for (const tpl of arg.matchAll(/`([^`]*)`/g)) {
          const head = tpl[1]!.split("${")[0]!;
          const ref = tpl[1]!.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/);
          const resolved = ref ? constant(ref[1]!) : head;
          if (resolved) bases.push(resolved);
          else missing.push(`${file}: template ${tpl[0]} (unresolved)`);
        }
        for (const id of arg.matchAll(/\b([A-Z][A-Z0-9_]+)\b/g)) {
          const v = constant(id[1]!);
          if (v) bases.push(v);
          else if (!/^(DEFAULT_PROFILE_ID)$/.test(id[1]!)) missing.push(`${file}: ${id[1]} (unresolved)`);
        }
        if (bases.length === 0 && !/^\s*(base|profileId|id)\b/.test(arg)) missing.push(`${file}: ${arg.trim()} (no constant)`);
        for (const base of bases) {
          const ok = known.has(base) || PROFILE_SIDE_PREFIXES.some((p) => base.startsWith(p));
          if (!ok) missing.push(`${file}: ${base}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
