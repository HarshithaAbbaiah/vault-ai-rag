// Scoring rules for the VaultAI evaluation. Pure functions, unit tested in tests/eval-score.test.mjs.
import { NOT_FOUND } from "../web/rag.js";

const norm = (s) =>
  s.toLowerCase()
    .replace(/[‘’ʼ]/g, "'") // curly apostrophes
    .replace(/[‐-―−]/g, "-") // dashes and hyphens
    .replace(/\s+/g, " ")
    .trim();

/** True if `text` contains the evidence phrase, ignoring case, quotes and line breaks. */
export function containsEvidence(text, evidence) {
  return norm(text).includes(norm(evidence));
}

/** 1-based rank of the first retrieved passage containing the evidence, or 0 if none does. */
export function evidenceRank(hits, evidence) {
  const i = hits.findIndex((h) => containsEvidence(h.chunk.text, evidence));
  return i + 1;
}

export function isRefusal(answer) {
  return norm(answer).includes(norm(NOT_FOUND).replace(/\.$/, ""));
}

const NEGATIVE = /\b(no|not|never|cannot|can't|isn't|aren't|won't|doesn't|don't|mustn't|must not)\b/;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function matchesAlternative(text, alt) {
  if (alt === "@negative") return NEGATIVE.test(text);
  const a = norm(alt);
  // Numbers must match whole ("5" must not match inside "15" or "5,000").
  if (/^[\d,.:]+$/.test(a)) return new RegExp(`(?<![\\d,.])${escape(a)}(?![\\d]|[,.]\\d)`).test(text);
  return text.includes(a);
}

/** True if the answer contains at least one alternative from every group. */
export function matchesExpect(answer, groups) {
  const text = norm(answer);
  return groups.every((alternatives) => alternatives.some((alt) => matchesAlternative(text, alt)));
}

/**
 * Grade one answer.
 * - Unanswerable questions are correct only when refused; anything else is a made-up answer.
 * - Answerable questions are correct when they contain the expected facts, aren't refused, and
 *   contain nothing from `reject` (a wrong alternative that shows the question was misunderstood).
 */
export function gradeAnswer(question, answer) {
  const refused = isRefusal(answer);
  if (question.type === "unanswerable") return { correct: refused, refused, madeUp: !refused, falseRefusal: false };
  const rejected = (question.reject ?? []).some((group) => matchesExpect(answer, [group]));
  const correct = !refused && !rejected && matchesExpect(answer, question.expect);
  return { correct, refused, madeUp: false, falseRefusal: refused };
}
