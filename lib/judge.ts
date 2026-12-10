import type { JudgeVerdict, QAItem, QuestionComment } from './types';

/**
 * The LLM judge's side of a question: rag-snap's answer judge scores every AI answer 1–5 and leaves a
 * comment, and this app turns that verdict into a comment from the judge plus a badge on the card.
 *
 * The verdict itself is part of the document (`QAItem.judgment`, written once with it). What the
 * reviewer acts on is the comment, seeded into the room under the fixed id `JUDGE_COMMENT_ID` by
 * `ensureSession` — fixed rather than a push id, so a seed can never add it twice. The badge shows while
 * that comment is open: resolving the comment hides it, reopening brings it back. It is a separate
 * thing from the reviewer's star rating and never feeds it.
 */

/** The comment id the judge's verdict is seeded under, in every question's thread. */
export const JUDGE_COMMENT_ID = 'judge';

/**
 * The judge's author id. Not a TeamMember id (those are sanitized emails and always contain `@`), so it
 * can never match `myMemberId` — which is what leaves nobody able to delete it. Resolving is the way to
 * clear it.
 */
export const JUDGE_AUTHOR_ID = 'llm-judge';
export const JUDGE_AUTHOR_NAME = 'LLM Judge';

export type JudgeRating = 'green' | 'yellow' | 'red';

/** rag-snap's `RatingFor`: 5 is green (paste as is), 3–4 yellow (check or edit), 1–2 red (fix or answer). */
export function judgeRatingFor(confidence: number): JudgeRating {
  if (confidence >= 5) return 'green';
  if (confidence >= 3) return 'yellow';
  return 'red';
}

const RATING_ACTION: Record<JudgeRating, string> = {
  green: 'Good to use as it is',
  yellow: 'Check or edit this answer',
  red: 'Fix or answer this question',
};

export function judgeRatingLabel(rating: JudgeRating): string {
  return RATING_ACTION[rating];
}

/**
 * How urgently a question needs a human, as the judge's verdict puts it — the inverse of its confidence:
 * 1–2 high, 3–4 medium, 5 low. A verdict the judge could not give (`error`, no score) is **high**: nobody,
 * human or model, has checked that answer yet.
 */
export type JudgePriority = 'high' | 'medium' | 'low';

/** Highest first — the order the filter lists them in. */
export const JUDGE_PRIORITIES: readonly JudgePriority[] = ['high', 'medium', 'low'];

export const JUDGE_PRIORITY_LABEL: Record<JudgePriority, string> = {
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

const PRIORITY_BY_RATING: Record<JudgeRating, JudgePriority> = {
  red: 'high',
  yellow: 'medium',
  green: 'low',
};

export function judgePriorityFor(verdict: JudgeVerdict): JudgePriority {
  return verdict.confidence === undefined ? 'high' : PRIORITY_BY_RATING[judgeRatingFor(verdict.confidence)];
}

/**
 * A question's priority while it still stands, or null. It stands while the judge's comment is open:
 * resolving the comment is how a reviewer says "dealt with", so the badge goes and the question drops out
 * of the priority filter, and a reopen brings both back. No judge comment (an unjudged file, or a room
 * seeded before judge comments existed) means no priority. The card's badge and the filter both read
 * this, so they cannot disagree about which questions are on the list.
 */
export function openJudgePriority(
  item: QAItem,
  comments: readonly QuestionComment[] | undefined
): JudgePriority | null {
  if (!item.judgment) return null;
  const judgeComment = comments?.find((c) => c.id === JUDGE_COMMENT_ID && c.authorId === JUDGE_AUTHOR_ID);
  if (!judgeComment || judgeComment.resolved) return null;
  return judgePriorityFor(item.judgment);
}

function isConfidence(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 5;
}

/**
 * Normalise rag-snap's raw `judgment` into a `JudgeVerdict`, or null when there is nothing usable.
 *
 * A verdict whose confidence is not an integer 1–5 is treated as one the judge could not give, not
 * coerced into a score. No key is ever set to `undefined` (RTDB refuses those).
 */
export function normalizeJudgment(raw: unknown): JudgeVerdict | null {
  if (!raw || typeof raw !== 'object') return null;
  const j = raw as Record<string, unknown>;
  const comment = typeof j.comment === 'string' ? j.comment.trim() : '';
  const error = typeof j.error === 'string' ? j.error.trim() : '';

  if (error || !isConfidence(j.confidence)) {
    return { error: error || 'The judge returned no usable score.' };
  }

  const out: JudgeVerdict = { confidence: j.confidence };
  if (comment) out.comment = comment;
  if (Array.isArray(j.issues)) {
    const issues = j.issues.filter((s): s is string => typeof s === 'string' && s.trim() !== '');
    if (issues.length) out.issues = issues;
  }
  if (isConfidence(j.pre_consistency_confidence) && j.pre_consistency_confidence !== j.confidence) {
    out.preConsistencyConfidence = j.pre_consistency_confidence;
  }
  return out;
}

/**
 * rag-snap's consistency pass names other answers by spreadsheet row, where row N is the result at index
 * N-2. Reviewers here work by question id, so every reference is rewritten to the id of that result.
 *
 * Two writers produce these. rag-snap's own label is always "conflicts with row 14" or "rows 14, 22"
 * (comma-separated, sorted). But the finding it quotes after the dash is the model's prose, which says
 * things like "Rows 2 and 3 disagree" or "rows 4-6", so the whole comment is translated, not just the
 * label, and lists may be joined by commas, "and" or ", and", with numeric ranges. A number left behind
 * would read as a question id and send the reviewer to the wrong question, so a reference is rewritten
 * whole or not at all: if any row in it falls outside the file it is left exactly as written.
 *
 * Each number is replaced in place, so the separators stay as the judge wrote them. A range becomes the
 * list of ids it covers, because ids need not be consecutive. A range wider than `MAX_RANGE` is left
 * alone rather than turned into a wall of ids.
 */
const ROW_TOKEN = String.raw`\d+(?:\s*[-–]\s*\d+)?`;
const ROW_SEPARATOR = String.raw`(?:\s*,\s*(?:and\s+)?|\s+and\s+)`;
const ROW_REF = new RegExp(String.raw`\b([Rr]ows?)\s+(${ROW_TOKEN}(?:${ROW_SEPARATOR}${ROW_TOKEN})*)\b`, 'g');
const MAX_RANGE = 20;

export function translateRowRefs(comment: string, idAtIndex: (index: number) => string | undefined): string {
  return comment.replace(ROW_REF, (whole, word: string, list: string) => {
    let count = 0;
    let failed = false;
    const translated = list.replace(new RegExp(ROW_TOKEN, 'g'), (token) => {
      const [from, to = from] = token.split(/\s*[-–]\s*/).map(Number);
      if (to < from || to - from >= MAX_RANGE) {
        failed = true;
        return token;
      }
      const ids: string[] = [];
      for (let row = from; row <= to; row++) {
        const id = idAtIndex(row - 2);
        if (id === undefined) failed = true;
        else ids.push(id);
      }
      count += ids.length;
      return ids.join(', ');
    });
    if (failed) return whole;
    const noun = count === 1 ? 'question' : 'questions';
    return `${word[0] === 'R' ? noun[0].toUpperCase() + noun.slice(1) : noun} ${translated}`;
  });
}

function issueLabel(issue: string): string {
  return issue.replace(/_/g, ' ');
}

/** The text of the judge's comment on one question. */
export function judgeCommentText(verdict: JudgeVerdict): string {
  if (verdict.confidence === undefined) {
    return (
      'Something went wrong judging this answer, so it has no confidence score. Check it by hand.' +
      (verdict.error ? ` Reason: ${verdict.error}` : '')
    );
  }

  const rating = judgeRatingFor(verdict.confidence);
  if (rating === 'green') {
    return `High confidence (5/5). ${RATING_ACTION.green}: the judge found no issues with this answer.`;
  }

  const parts = [`Confidence ${verdict.confidence}/5. ${RATING_ACTION[rating]}.`];
  if (verdict.preConsistencyConfidence !== undefined) {
    parts.push(`(Lowered from ${verdict.preConsistencyConfidence}/5 by the consistency check.)`);
  }
  if (verdict.comment) parts.push(verdict.comment);
  if (verdict.issues?.length) parts.push(`Issues: ${verdict.issues.map(issueLabel).join(', ')}.`);
  return parts.join(' ');
}

/** The judge comments to seed a new room with, keyed by item id. Items with no verdict get none. */
export function judgeCommentsFor(items: QAItem[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of items) {
    if (item.judgment) out[item.id] = judgeCommentText(item.judgment);
  }
  return out;
}
