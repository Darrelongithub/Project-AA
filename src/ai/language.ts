/**
 * Deterministic language detection for incoming correspondence.
 * Identifies common institutional correspondence languages without external
 * API calls so every message carries a language tag and confidence score.
 */

export interface LanguageDetection {
  code: string;
  label: string;
  confidence: number;
}

const LANGUAGE_PROFILES: Array<{ code: string; label: string; words: Set<string>; script?: RegExp }> = [
  {
    code: "sw",
    label: "Swahili",
    words: new Set([
      "habari", "jambo", "asante", "tafadhali", "karibu", "ninaomba", "naomba",
      "kuhusu", "malipo", "ada", "mtoto", "mwanafunzi", "shule", "mzazi",
      "nyaraka", "tarehe", "ndugu", "bwana", "bibi", "wakati", "samahani",
      "nataka", "ningependa", "kupata", "taarifa", "maombi", "usajili",
      "kwa", "na", "ya", "wa", "ni", "au", "lakini", "pia", "hii", "hayo", "yangu",
    ]),
  },
  {
    code: "fr",
    label: "French",
    words: new Set([
      "bonjour", "bonsoir", "merci", "veuillez", "madame", "monsieur", "demande",
      "dossier", "inscription", "frais", "paiement", "ecole", "eleve", "parent",
      "documents", "suite", "pour", "avec", "dans", "nous", "vous", "votre",
      "notre", "mais", "sont", "cette", "est", "les", "des", "une", "que", "qui",
      "cordialement", "salutations", "pouvez", "souhaite",
    ]),
  },
  {
    code: "es",
    label: "Spanish",
    words: new Set([
      "hola", "gracias", "por", "favor", "estimado", "estimada", "solicitud",
      "informacion", "documentos", "pago", "cuota", "escuela", "estudiante",
      "padre", "madre", "para", "con", "los", "las", "una", "que", "del",
      "esta", "este", "como", "sobre", "tengo", "quiero", "podria", "saludos",
      "atentamente", "buenos", "dias", "tardes",
    ]),
  },
  {
    code: "de",
    label: "German",
    words: new Set([
      "hallo", "guten", "tag", "danke", "bitte", "sehr", "geehrte", "geehrter",
      "anmeldung", "antrag", "dokumente", "zahlung", "schule", "schueler",
      "eltern", "gebuehren", "und", "der", "die", "das", "ein", "eine",
      "mit", "fuer", "ich", "wir", "sie", "haben", "kann", "moechte",
      "freundlichen", "gruessen", "viele", "gruesse",
    ]),
  },
  {
    code: "pt",
    label: "Portuguese",
    words: new Set([
      "ola", "obrigado", "obrigada", "por", "favor", "prezado", "prezada",
      "solicitacao", "informacoes", "documentos", "pagamento", "escola",
      "aluno", "pais", "para", "com", "uma", "dos", "das", "que", "nao",
      "voce", "nosso", "nossa", "sobre", "gostaria", "atenciosamente",
      "bom", "dia", "boa", "tarde",
    ]),
  },
  {
    code: "en",
    label: "English",
    words: new Set([
      "the", "and", "for", "that", "this", "with", "from", "have", "please",
      "thank", "thanks", "hello", "dear", "regards", "kind", "would", "could",
      "should", "about", "your", "our", "application", "documents", "payment",
      "invoice", "receipt", "fee", "fees", "enquiry", "inquiry", "status",
      "update", "attached", "submitted", "regarding", "request", "help",
      "student", "parent", "school", "term", "schedule", "follow", "reminder",
    ]),
  },
];

function stripAccents(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export function detectLanguage(text: string): LanguageDetection {
  const sample = (text || "").trim();
  if (!sample) return { code: "en", label: "English", confidence: 0 };

  if (/[\u0600-\u06FF]/.test(sample)) {
    const arabicChars = (sample.match(/[\u0600-\u06FF]/g) ?? []).length;
    if (arabicChars >= 3) return { code: "ar", label: "Arabic", confidence: Math.min(0.98, 0.65 + arabicChars / 40) };
  }
  if (/[\u4E00-\u9FFF]/.test(sample)) {
    const cjkChars = (sample.match(/[\u4E00-\u9FFF]/g) ?? []).length;
    if (cjkChars >= 2) return { code: "zh", label: "Chinese", confidence: Math.min(0.98, 0.65 + cjkChars / 20) };
  }
  if (/[\u0400-\u04FF]/.test(sample)) {
    const cyrillicChars = (sample.match(/[\u0400-\u04FF]/g) ?? []).length;
    if (cyrillicChars >= 3) return { code: "ru", label: "Russian", confidence: Math.min(0.98, 0.65 + cyrillicChars / 30) };
  }

  const tokens = stripAccents(sample.toLowerCase()).match(/[a-z]{2,}/g) ?? [];
  if (tokens.length === 0) return { code: "en", label: "English", confidence: 0 };

  const scores = LANGUAGE_PROFILES.map((profile) => {
    let hits = 0;
    for (const token of tokens) {
      if (profile.words.has(token)) hits++;
    }
    // Slight weighting against ultra-common overlap words ("por", "para") handled via ratio
    return { code: profile.code, label: profile.label, hits, ratio: hits / tokens.length };
  }).sort((a, b) => b.hits - a.hits || b.ratio - a.ratio);

  const best = scores[0];
  const second = scores[1];
  if (best.hits === 0) return { code: "und", label: "Unknown", confidence: 0 };

  const margin = second ? (best.hits - second.hits) / Math.max(best.hits, 1) : 1;
  const rawConf = Math.min(0.98, Math.max(0.35, 0.35 + best.ratio * 0.9 + margin * 0.25));
  return {
    code: best.code,
    label: best.label,
    confidence: Number(rawConf.toFixed(2)),
  };
}
