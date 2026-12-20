/**
 * Institutional Knowledge Base: safe text extraction (TXT/MD/CSV/DOCX/PDF),
 * SSRF-guarded website import validation, department-scoped retrieval with
 * source citations, and anti-hallucination missing-information detection.
 *
 * ARS MUST NEVER invent institutional policies, fees, deadlines, or
 * requirements when no approved knowledge source answers the enquiry.
 */
import * as zlib from "node:zlib";
import { createHash } from "node:crypto";
import { pdfExtractText } from "../extraction/pdfText";

export const MAX_KB_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_DOCX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024;

export interface KnowledgeSourceRef {
  kind: "document" | "faq";
  id: number;
  title: string;
  version: number;
  category: string;
  snippet: string;
  score: number;
}

export interface KnowledgeRetrievalResult {
  sources: KnowledgeSourceRef[];
  missingInfo: boolean;
  topScore: number;
}

export function hashContent(text: string): string {
  return createHash("sha256").update(String(text ?? "").trim()).digest("hex");
}

/** Extract word/document.xml text from a DOCX zip buffer using only Node built-ins (no external deps). */
export function extractDocxText(buffer: Buffer): string {
  if (buffer.length < 30 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw new Error("File is not a valid DOCX archive");
  }
  let offset = 0;
  while (offset + 30 <= buffer.length) {
    const sig = buffer.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = buffer.readUInt16LE(offset + 8);
    const compSize = buffer.readUInt32LE(offset + 18);
    const uncompSize = buffer.readUInt32LE(offset + 22);
    const nameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    if (dataStart > buffer.length) break;
    const filename = buffer.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const dataEnd = dataStart + compSize;
    if (dataEnd > buffer.length) break;

    if (filename === "word/document.xml") {
      if (uncompSize > MAX_DOCX_UNCOMPRESSED_BYTES) {
        throw new Error("DOCX document.xml exceeds safe extraction size limit");
      }
      const compressed = buffer.subarray(dataStart, dataEnd);
      let xmlBuf: Buffer;
      if (method === 0) {
        xmlBuf = compressed;
      } else if (method === 8) {
        xmlBuf = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_DOCX_UNCOMPRESSED_BYTES });
      } else {
        throw new Error(`Unsupported DOCX compression method (${method})`);
      }
      return decodeXmlText(xmlBuf.toString("utf8"));
    }
    offset = dataEnd;
  }
  throw new Error("DOCX archive does not contain word/document.xml");
}

function decodeXmlText(xml: string): string {
  return xml
    .replace(/<\/w:p>/gi, "\n")
    .replace(/<w:tab\/>/gi, "\t")
    .replace(/<w:br\/>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function stripHtmlToText(html: string): string {
  return String(html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<\/(p|div|h[1-6]|li|tr|br)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function extractKnowledgeFileText(buffer: Buffer, filename: string, mime: string): Promise<string> {
  if (buffer.length > MAX_KB_UPLOAD_BYTES) throw new Error("Document exceeds 10 MB limit");
  const lowerName = filename.toLowerCase();
  const lowerMime = mime.toLowerCase();

  if (lowerName.endsWith(".pdf") || lowerMime === "application/pdf") {
    const rawText = await pdfExtractText(buffer);
    const text = (rawText ?? "").trim();
    if (!text) throw new Error("No extractable text found in PDF (scanned PDFs can be pasted manually)");
    return text;
  }
  if (lowerName.endsWith(".docx") || lowerMime.includes("wordprocessingml.document")) {
    return extractDocxText(buffer);
  }
  if (lowerName.endsWith(".html") || lowerName.endsWith(".htm") || lowerMime === "text/html") {
    return stripHtmlToText(buffer.toString("utf8"));
  }
  if (
    lowerName.endsWith(".txt") || lowerName.endsWith(".md") || lowerName.endsWith(".csv") || lowerName.endsWith(".json") ||
    lowerMime.startsWith("text/")
  ) {
    return buffer.toString("utf8").replace(/\u0000/g, "").trim();
  }
  throw new Error("Unsupported document format. Supported: PDF, DOCX, TXT, MD, CSV, HTML.");
}

/** Reject loopback, private RFC1918, link-local, metadata, and non-HTTP(S) URLs (SSRF protection). */
export function validateSafeExternalUrl(raw: string): { ok: boolean; url?: URL; error?: string } {
  let parsed: URL;
  try {
    parsed = new URL(String(raw ?? "").trim());
  } catch {
    return { ok: false, error: "Invalid URL format" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "Only http:// and https:// URLs are permitted" };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^\[?(?:fc|fd|fe80)/i.test(host)
  ) {
    return { ok: false, error: "Private, loopback, and link-local addresses are blocked" };
  }
  return { ok: true, url: parsed };
}

const STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "what", "when", "where",
  "which", "will", "would", "could", "should", "about", "your", "our", "you", "are",
  "was", "were", "can", "may", "not", "but", "how", "who", "why", "please", "dear",
  "hello", "kind", "regards", "thank", "thanks", "does", "did", "been", "being", "into",
  "also", "just", "like", "know", "need", "want", "tell", "give", "more", "some", "any",
]);

function tokenize(text: string): string[] {
  return (String(text ?? "").toLowerCase().match(/[a-z0-9]{2,}/g) ?? []).filter((t) => !STOPWORDS.has(t));
}

function makeSnippet(text: string, terms: string[], maxLen = 220): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const lower = clean.toLowerCase();
  let bestPos = 0;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0) {
      bestPos = Math.max(0, idx - 60);
      break;
    }
  }
  const slice = clean.slice(bestPos, bestPos + maxLen);
  return `${bestPos > 0 ? "…" : ""}${slice}${bestPos + maxLen < clean.length ? "…" : ""}`;
}

export interface SearchableKbDoc {
  id: number;
  title: string;
  category: string;
  department_id: number | null;
  version: number;
  content_text: string;
  active: number;
}

export interface SearchableKbFaq {
  id: number;
  question: string;
  answer: string;
  category: string;
  department_id: number | null;
  keywords: string;
  active: number;
}

export const KB_MIN_RELEVANCE_SCORE = 0.25;

/**
 * Retrieve relevant institutional knowledge strictly filtered by tenant & department scope.
 * If no document or FAQ scores >= KB_MIN_RELEVANCE_SCORE, `missingInfo` is true so callers
 * refuse to fabricate policies, fee amounts, or deadlines.
 */
export function rankKnowledge(
  query: string,
  docs: SearchableKbDoc[],
  faqs: SearchableKbFaq[],
  opts: { departmentId?: number | null; limit?: number; minScore?: number } = {},
): KnowledgeRetrievalResult {
  const queryTerms = [...new Set(tokenize(query))];
  const limit = Math.max(1, Math.min(10, opts.limit ?? 5));
  const minScore = opts.minScore ?? KB_MIN_RELEVANCE_SCORE;
  if (queryTerms.length === 0) {
    return { sources: [], missingInfo: true, topScore: 0 };
  }

  const allowedByDept = (deptId: number | null): boolean => {
    if (deptId === null) return true; // org-wide knowledge
    if (opts.departmentId === undefined || opts.departmentId === null) return true; // admin/unrestricted caller
    return deptId === opts.departmentId;
  };

  const candidates: KnowledgeSourceRef[] = [];

  for (const doc of docs) {
    if (!doc.active || !allowedByDept(doc.department_id)) continue;
    const titleTokens = new Set(tokenize(doc.title));
    const bodyTokens = tokenize(doc.content_text);
    const freq = new Map<string, number>();
    for (const t of bodyTokens) freq.set(t, (freq.get(t) ?? 0) + 1);

    let hits = 0;
    let bonus = 0;
    for (const term of queryTerms) {
      const f = freq.get(term) ?? 0;
      if (f > 0 || titleTokens.has(term)) {
        hits++;
        bonus += (titleTokens.has(term) ? 0.22 : 0) + Math.min(0.18, f * 0.06);
      }
    }
    if (hits === 0) continue;
    const coverage = hits / queryTerms.length;
    const score = Number(Math.min(1, coverage * 0.65 + bonus).toFixed(2));
    if (score >= minScore) {
      candidates.push({
        kind: "document",
        id: doc.id,
        title: doc.title,
        version: doc.version,
        category: doc.category,
        snippet: makeSnippet(doc.content_text, queryTerms),
        score,
      });
    }
  }

  for (const faq of faqs) {
    if (!faq.active || !allowedByDept(faq.department_id)) continue;
    const hay = `${faq.question} ${faq.keywords} ${faq.answer}`;
    const qTokens = new Set(tokenize(`${faq.question} ${faq.keywords}`));
    const allTokens = new Set(tokenize(hay));
    let hits = 0;
    let bonus = 0;
    for (const term of queryTerms) {
      if (allTokens.has(term)) {
        hits++;
        if (qTokens.has(term)) bonus += 0.2;
      }
    }
    if (hits === 0) continue;
    const coverage = hits / queryTerms.length;
    const score = Number(Math.min(1, coverage * 0.72 + bonus).toFixed(2));
    if (score >= minScore) {
      candidates.push({
        kind: "faq",
        id: faq.id,
        title: faq.question,
        version: 1,
        category: faq.category,
        snippet: makeSnippet(faq.answer, queryTerms),
        score,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
  const sources = candidates.slice(0, limit);
  const topScore = sources[0]?.score ?? 0;
  return {
    sources,
    missingInfo: sources.length === 0,
    topScore,
  };
}
