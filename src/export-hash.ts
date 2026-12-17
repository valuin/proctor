// Sound export-level / symbol-level early cutoff for pure declaration-only TS/JS modules.
//
// When every importer in a test's dynamic `trace.files` consumes only named exports from a
// pure module (no top-level side effects, no dynamic import/require, no namespace/default import),
// hash only the module's import header plus the transitive internal dependency closure of the
// referenced exports. Any non-pure statement or dynamic import falls back to whole-file hashing.
import { createHash } from "node:crypto";
import path from "node:path";

import { isTsModule, stripToCanonicalJs } from "./hash.ts";

const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/i;
const RESOLVE_EXTS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js"];

function resolveRelativeTarget(importerRel: string, spec: string, traceSet: Set<string>): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const baseDir = path.posix.dirname(importerRel);
  const joined = path.posix.normalize(baseDir === "." ? spec : `${baseDir}/${spec}`);
  for (const ext of RESOLVE_EXTS) {
    const cand = ext ? `${joined}${ext}` : joined;
    if (traceSet.has(cand)) return cand;
  }
  // Handle `.js` specifier mapping to `.ts` / `.tsx` (TypeScript NodeNext style).
  if (/\.[cm]?js$/i.test(joined)) {
    const stem = joined.replace(/\.[cm]?js$/i, "");
    for (const ext of [".ts", ".tsx", ".mts", ".cts"]) {
      if (traceSet.has(`${stem}${ext}`)) return `${stem}${ext}`;
    }
  }
  return undefined;
}

/**
 * Strips comments and string contents (preserving string quotes) enough to scan import/export
 * statements accurately without false matches inside comments.
 */
function stripCommentsOnly(code: string): string {
  let out = "";
  const n = code.length;
  for (let i = 0; i < n; ) {
    const ch = code[i]!;
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = code[i]!;
        out += c;
        i++;
        if (c === "\\" && i < n) { out += code[i]!; i++; continue; }
        if (c === q) break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Scans all files in `traceFiles` to find which targets are imported strictly via static named
 * imports. Returns a map `targetRel -> sorted usedExportNames[]` ONLY for targets where every
 * importer uses static named imports and no dynamic `import()` / `require()` exists in the trace.
 */
export function collectStaticNamedExports(
  traceFile: string,
  traceFiles: string[],
  fsSet: Set<string>,
  readSource: (rel: string) => string | undefined,
): Map<string, string[]> {
  const traceSet = new Set(traceFiles);
  const used = new Map<string, Set<string>>();
  const tainted = new Set<string>([traceFile, ...fsSet]);

  const markUsed = (target: string, names: string[]) => {
    if (tainted.has(target)) return;
    let s = used.get(target);
    if (!s) { s = new Set(); used.set(target, s); }
    for (const n of names) s.add(n);
  };

  for (const rel of traceFiles) {
    if (!CODE_FILE_RE.test(rel)) continue;
    const raw = readSource(rel);
    if (raw === undefined) return new Map();
    const cleaned = stripCommentsOnly(raw);
    // Any dynamic import() or require() anywhere in the trace disables export narrowing for safety.
    if (/\b(?:require|import)\s*\(/.test(cleaned)) return new Map();

    // Parse all static `import ... from "..."` and `export ... from "..."` statements.
    const stmtRe = /\b(import|export)\s+([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
    let m: RegExpExecArray | null;
    while ((m = stmtRe.exec(cleaned)) !== null) {
      const kind = m[1]!;
      const clause = m[2]!.trim();
      const spec = m[3]!;
      const target = resolveRelativeTarget(rel, spec, traceSet);
      if (!target) continue;
      if (clause.startsWith("type ")) continue; // Type-only import/export has no runtime dependency.
      // Only pure `{ a, b as c }` named clause is narrowable; default, `* as`, or mixed clauses taint.
      if (/^\{[\s\S]*\}$/.test(clause)) {
        const inner = clause.slice(1, -1);
        const names: string[] = [];
        let ok = true;
        for (const part of inner.split(",")) {
          const item = part.trim();
          if (!item) continue;
          if (item.startsWith("type ")) continue;
          const asMatch = item.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?$/);
          if (!asMatch) { ok = false; break; }
          const sym = asMatch[1]!;
          if (sym === "default") { ok = false; break; }
          names.push(sym);
        }
        if (ok && names.length > 0) markUsed(target, names);
        else if (kind === "import" || !ok) tainted.add(target);
      } else {
        tainted.add(target);
      }
    }

    // Side-effect-only imports: `import "./foo"`
    const sideRe = /\bimport\s+["']([^"']+)["']/g;
    while ((m = sideRe.exec(cleaned)) !== null) {
      const target = resolveRelativeTarget(rel, m[1]!, traceSet);
      if (target) tainted.add(target);
    }
  }

  const out = new Map<string, string[]>();
  for (const [target, syms] of used) {
    if (!tainted.has(target) && syms.size > 0 && isTsModule(target)) {
      out.set(target, [...syms].sort());
    }
  }
  return out;
}

/** Splits canonical JS (already stripped of TS types and comments) into top-level statements. */
function splitTopLevelStatements(code: string): string[] | undefined {
  const stmts: string[] = [];
  let start = 0;
  let brace = 0, paren = 0, bracket = 0;
  const n = code.length;
  for (let i = 0; i < n; ) {
    const ch = code[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < n) {
        const c = code[i]!;
        i++;
        if (c === "\\" && i < n) { i++; continue; }
        if (c === q) break;
      }
      continue;
    }
    if (ch === "{") { brace++; i++; continue; }
    if (ch === "}") {
      brace--;
      if (brace < 0) return undefined;
      i++;
      if (brace === 0 && paren === 0 && bracket === 0) {
        // Function or class declaration ends at `}` (consume optional trailing `;`).
        const seg = code.slice(start, i).trim();
        if (/^(?:export\s+)?(?:async\s+)?(?:function\b|class\b)/.test(seg)) {
          while (i < n && (code[i] === " " || code[i] === "\t" || code[i] === ";")) i++;
          stmts.push(seg);
          start = i;
        }
      }
      continue;
    }
    if (ch === "(") { paren++; i++; continue; }
    if (ch === ")") { paren--; if (paren < 0) return undefined; i++; continue; }
    if (ch === "[") { bracket++; i++; continue; }
    if (ch === "]") { bracket--; if (bracket < 0) return undefined; i++; continue; }
    if (ch === ";" && brace === 0 && paren === 0 && bracket === 0) {
      const seg = code.slice(start, i).trim();
      if (seg) stmts.push(seg);
      i++;
      start = i;
      continue;
    }
    i++;
  }
  if (brace !== 0 || paren !== 0 || bracket !== 0) return undefined;
  const tail = code.slice(start).trim();
  if (tail) stmts.push(tail);
  return stmts;
}

/**
 * Checks whether a `const` initializer is pure (evaluating it at module load time cannot cause
 * side effects): primitive literal, arrow function, function expression, or regex literal.
 */
function isPureInitializer(rhs: string): boolean {
  const t = rhs.trim();
  if (/^(?:true|false|null|undefined|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?n?|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^$`]*`)$/.test(t)) return true;
  if (/^(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/.test(t)) return true;
  return false;
}

/**
 * Decomposes a pure declaration-only TS module into per-export content hashes covering
 * the module's import header + each export's transitive internal dependency closure.
 * Returns `undefined` if the module contains any top-level side effect or unsupported syntax.
 */
export function decomposeExportHashes(rel: string, rawSource: string): Map<string, string> | undefined {
  const js = stripToCanonicalJs(rel, rawSource);
  if (!js) return undefined;
  const stmts = splitTopLevelStatements(js);
  if (!stmts || stmts.length === 0) return undefined;

  const imports: string[] = [];
  const units = new Map<string, string>(); // internalName -> canonical statement text
  const exports = new Map<string, string>(); // exportName -> internalName

  for (const raw of stmts) {
    const stmt = raw.trim();
    if (!stmt || stmt === '"use strict"' || stmt === "'use strict'") continue;
    if (/^import\s/.test(stmt)) {
      imports.push(stmt);
      continue;
    }
    // `export { a, b as c }` (local re-export list; NOT `export { ... } from "..."`)
    const expList = stmt.match(/^export\s*\{([^}]+)\}$/);
    if (expList) {
      for (const part of expList[1]!.split(",")) {
        const p = part.trim();
        if (!p) continue;
        const m = p.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/);
        if (!m) return undefined;
        exports.set(m[2] ?? m[1]!, m[1]!);
      }
      continue;
    }
    // `export { a, b as c } from "./other"` (pure barrel re-export)
    const barrel = stmt.match(/^export\s*\{([^}]+)\}\s*from\s*(["'][^"']+["'])$/);
    if (barrel) {
      const fromSpec = barrel[2]!;
      for (const part of barrel[1]!.split(",")) {
        const p = part.trim();
        if (!p) continue;
        const m = p.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/);
        if (!m) return undefined;
        const local = m[1]!;
        const exported = m[2] ?? local;
        const key = `__reexp_${exported}`;
        units.set(key, `export{${local} as ${exported}}from${fromSpec}`);
        exports.set(exported, key);
      }
      continue;
    }
    // Function declaration: `[export] [async] function NAME(...) { ... }`
    const fnMatch = stmt.match(/^(export\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\b/);
    if (fnMatch) {
      const name = fnMatch[2]!;
      if (units.has(name)) return undefined;
      units.set(name, stmt);
      if (fnMatch[1]) exports.set(name, name);
      continue;
    }
    // Class declaration (reject `static {` blocks which execute at module load time)
    const clsMatch = stmt.match(/^(export\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/);
    if (clsMatch && !/\bstatic\s*\{/.test(stmt)) {
      const name = clsMatch[2]!;
      if (units.has(name)) return undefined;
      units.set(name, stmt);
      if (clsMatch[1]) exports.set(name, name);
      continue;
    }
    // Pure `const NAME = <pure-expr>`
    const constMatch = stmt.match(/^(export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([\s\S]+)$/);
    if (constMatch && isPureInitializer(constMatch[3]!)) {
      const name = constMatch[2]!;
      if (units.has(name)) return undefined;
      units.set(name, stmt);
      if (constMatch[1]) exports.set(name, name);
      continue;
    }
    // Any other statement (top-level call, `let`/`var`, `export default`, `export *`, control flow): non-pure!
    return undefined;
  }

  if (exports.size === 0) return undefined;
  const header = imports.join("\n");
  const result = new Map<string, string>();
  const prefix = typeof Bun !== "undefined" && typeof Bun.Transpiler === "function" ? "eb1:" : "en1:";

  for (const [expName, rootUnit] of exports) {
    if (!units.has(rootUnit)) return undefined;
    const seen = new Set<string>([rootUnit]);
    const queue = [rootUnit];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const body = units.get(cur)!;
      const idents = body.match(/\b[A-Za-z_$][A-Za-z0-9_$]*\b/g) ?? [];
      for (const id of idents) {
        if (!seen.has(id) && units.has(id)) {
          seen.add(id);
          queue.push(id);
        }
      }
    }
    const h = createHash("sha256");
    h.update(`exp:v1\n${header}\n`);
    for (const u of [...seen].sort()) {
      h.update(`${u}:${units.get(u)}\n`);
    }
    result.set(expName, `${prefix}${h.digest("hex")}`);
  }
  return result;
}

/**
 * Computes a combined hash for `usedExports` from `rel`, or returns `undefined` if `rel` is
 * not pure-decomposable or any requested export is missing (caller falls back to whole-file hash).
 */
export function exportSubsetHash(rel: string, rawSource: string, usedExports: string[]): string | undefined {
  const map = decomposeExportHashes(rel, rawSource);
  if (!map) return undefined;
  const h = createHash("sha256");
  h.update("proctor-exp-subset:v1\n");
  for (const sym of [...usedExports].sort()) {
    const digest = map.get(sym);
    if (!digest) return undefined;
    h.update(`${sym}:${digest}\n`);
  }
  return `ex:${h.digest("hex")}`;
}
