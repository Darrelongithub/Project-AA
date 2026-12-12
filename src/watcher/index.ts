/**
 * /watcher — one narrow sanity check that runs ONLY when the rules engine
 * returned Green, before any auto-reply is allowed to fire.
 *
 * It never sets Green/Orange/Red by itself: it can only DOWNGRADE a Green
 * verdict (→ Red + a watcher_flag). If it says nothing is off, the rules
 * engine's Green stands.
 *
 * Only the deterministic heuristic is wired into production. Model checks
 * remain disabled until they have an explicit gateway task, budget and review
 * contract; no watcher call may bypass the AI control plane.
 */
import type { WatcherInput, WatcherResult } from "../types";
import { normalizeName } from "../rules";

const SUSPICIOUS_RE = /\b(specimen|sample\s+copy|void|not\s+valid|cancelled|draft\s+copy)\b/i;

export function heuristicWatcher(input: WatcherInput): WatcherResult {
  const concerns: string[] = [];

  // 1. Watermarks / markers that suggest a document isn't the real thing.
  for (const d of input.docs) {
    const m = d.textExcerpt.match(SUSPICIOUS_RE);
    if (m) {
      concerns.push(
        `${d.document_type}: text contains "${m[0]}" — possibly a specimen/sample rather than an original`
      );
    }
  }

  // 2. The same file content submitted as two different document types.
  const seen = new Map<string, string>();
  for (const d of input.docs) {
    const norm = d.textExcerpt.replace(/\s+/g, " ").trim().slice(0, 400);
    if (norm.length < 40) continue;
    const prev = seen.get(norm);
    if (prev && prev !== d.document_type) {
      concerns.push(
        `identical content submitted as both ${prev} and ${d.document_type} — possible wrong-file upload`
      );
    } else {
      seen.set(norm, d.document_type);
    }
  }

  // 3. Names disagreeing across documents (belt-and-braces; rules flags too).
  const names = new Set<string>();
  for (const d of input.docs) {
    const n = normalizeName(d.name);
    if (n.length >= 3) names.add(n);
  }
  if (names.size > 1) {
    concerns.push(`names differ across documents: ${[...names].join(" vs ")}`);
  }

  return { flagged: concerns.length > 0, concerns, source: "heuristic" };
}

export type Watcher = (input: WatcherInput) => Promise<WatcherResult>;

export function makeHeuristicWatcher(): Watcher {
  return async (input) => heuristicWatcher(input);
}
