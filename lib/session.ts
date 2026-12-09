import { ref, update, remove, onValue, get, push, runTransaction, serverTimestamp } from 'firebase/database';
import { db } from './firebase';
import { SECTION_ALGO_VERSION } from './sectioning';
import { JUDGE_AUTHOR_ID, JUDGE_AUTHOR_NAME, JUDGE_COMMENT_ID, judgeCommentsFor } from './judge';
import type { ItemStatus, ParsedQAFile, QuestionComment, SessionState } from './types';

/**
 * Firebase RTDB forbids ".", "$", "#", "[", "]" and "/" in keys.
 *
 * Item IDs like "1.1" and section keys taken from producer-supplied labels ("Security/Compliance")
 * can contain any of them, and an unescaped "/" is the dangerous one: RTDB reads it as a path
 * separator and silently nests the value instead of rejecting it. "%" is escaped first and unescaped
 * last so the mapping is reversible even for a key that already contains a percent sequence.
 *
 * Exported because section keys are derived from item ids and so carry the same restriction, and
 * because the dashboard reads these maps through its own module. One codec for every key under a
 * session node — a second, parallel implementation is how the two halves of a map end up disagreeing
 * about what a key is called.
 */
const KEY_ESCAPES: Array<[string, string]> = [
  ['%', '%25'],
  ['.', '%2E'],
  ['$', '%24'],
  ['#', '%23'],
  ['[', '%5B'],
  [']', '%5D'],
  ['/', '%2F'],
];

export function encodeKey(key: string): string {
  return KEY_ESCAPES.reduce((acc, [ch, esc]) => acc.split(ch).join(esc), key);
}

export function decodeKey(key: string): string {
  return [...KEY_ESCAPES]
    .reverse()
    .reduce((acc, [ch, esc]) => acc.split(esc).join(ch), key);
}

function encodeKeys<T>(map: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(map)) out[encodeKey(k)] = v;
  return out;
}

export function decodeKeys<T>(map: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(map)) out[decodeKey(k)] = v;
  return out;
}

/** Whether a snapshot node exists and holds at least one entry. RTDB drops empty nodes, but a node
 * whose entries were all cleared can still arrive as an empty object from a local write. */
function hasEntries(node: unknown): boolean {
  return (
    typeof node === 'object' && node !== null && Object.keys(node).length > 0
  );
}

/**
 * The legacy `approvals` node, read as `itemStatus`.
 *
 * Approval used to be stored as `approvals: { [itemId]: true }` and is now
 * `itemStatus: { [itemId]: "approved" }`. The two record the same fact — `"approved"` is a
 * generalization of that `true`, and `ItemStatus` has no other member — so the mapping is total and a
 * room approved before the rename loses nothing by being read through it.
 *
 * Read-only, and deliberately not written back. A room is only rewritten under this key when someone
 * actually approves or withdraws in it, so an untouched room keeps its old node and stays readable by
 * any build still on the old name. Only truthy values map: `approvals` had no `false`, but a hand-edited
 * node might, and that means not approved.
 */
function mapLegacyApprovals(node: unknown): Record<string, ItemStatus> {
  if (typeof node !== 'object' || node === null) return {};
  const out: Record<string, ItemStatus> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (value) out[key] = 'approved';
  }
  return out;
}

/**
 * A session for a document nobody has touched yet: the results plus empty overlay maps.
 *
 * One place to build this, so that adding an overlay map cannot leave a caller seeding a session that
 * is missing it. Both callers — opening a document, and receiving a handed-off batch — used to spell
 * the literal out themselves.
 *
 * `ownerIds` is how a project created with its team already chosen gets those owners: they are part of
 * the seed rather than a write that follows it. That ordering is not a preference. `ensureSession`
 * seeds in a `runTransaction` that **aborts when the node already exists**, so writing
 * `projectAssignees` first would create `sessions/<id>`, the seed would then abort, and the room would
 * be left with no `data`, no `filename` and no `sectionAlgoVersion` — a room the inspector cannot
 * read. Seeded here, it is one atomic write with no race.
 *
 * Takes `string[]` and converts internally, deliberately: `string[]` is what every signature in the
 * app deals in (`setProjectAssignees`, `TeamMemberMultiSelect`'s `value`) and `Record<string, true>`
 * is only the storage shape, so this is the single place the two meet going in — as `ownerIdsOf` in
 * `lib/projects.ts` is the single place they meet coming out.
 */
export function newSessionState(
  data: ParsedQAFile,
  filename: string,
  ownerIds: string[] = []
): SessionState {
  const projectAssignees: Record<string, true> = {};
  for (const id of ownerIds) projectAssignees[id] = true;

  return {
    data,
    filename,
    editedAnswers: {},
    ratings: {},
    contextUrls: {},
    itemStatus: {},
    projectAssignees,
    sectionAssignees: {},
    sectionReviewers: {},
    comments: {},
  };
}

/**
 * Create the session node for a doc if it does not exist yet.
 *
 * The session id is the doc's saved-file id, so opening the same doc always lands in the same room.
 * That makes this idempotent by design: the first tab to open a doc seeds the node, and every later
 * open is a no-op that leaves the existing overlays alone.
 *
 * The seed runs as a transaction rather than a read followed by a write, because the two are not the
 * same thing under concurrency. Two people opening a doc at the same moment both saw the node
 * missing, and both then wrote the whole node, so the second write replaced the first — taking with
 * it any overlay the first person had already made in the gap. A transaction re-runs its handler
 * against the server's current value, so exactly one seed lands and any node that already exists is
 * left completely alone.
 */
export async function ensureSession(sessionId: string, state: SessionState): Promise<void> {
  const sessionRef = ref(db, `sessions/${sessionId}`);
  // Fixed outside the handler: the handler can run more than once, and the node's creation time
  // should not depend on how many attempts contention happened to cost.
  const createdAt = Date.now();
  const judgeComments = seedJudgeComments(state.data, createdAt);

  await runTransaction(sessionRef, (current) => {
    // `undefined` aborts the transaction without writing. The node is already seeded, which is the
    // ordinary case for every open after the first, so there is nothing to do and nothing to report.
    if (current !== null) return undefined;

    return {
      data: state.data,
      filename: state.filename,
      editedAnswers: encodeKeys(state.editedAnswers),
      ratings: encodeKeys(state.ratings),
      contextUrls: encodeKeys(state.contextUrls),
      itemStatus: encodeKeys(state.itemStatus),
      sectionAssignees: encodeKeys(state.sectionAssignees),
      sectionReviewers: encodeKeys(state.sectionReviewers),
      // Keyed by TeamMember.id, which is a sanitized email and already free of forbidden characters,
      // so this map is the one that is stored as-is.
      projectAssignees: state.projectAssignees,
      // Stamped once, at seed. The room keeps the rules its section keys were minted under, so a
      // later build resolving the same doc differently can notice rather than quietly show every
      // section as unassigned.
      sectionAlgoVersion: SECTION_ALGO_VERSION,
      // The LLM judge's verdict on each question, as an open comment from the judge. Seeded here, in
      // the one write that creates the room, so it lands exactly once: the id is fixed rather than a
      // push id, and this transaction aborts on any room that already exists — which also means a
      // room seeded before judging existed never receives them.
      ...(judgeComments ? { comments: judgeComments } : {}),
      createdAt,
    };
  });
}

/** The seed's `comments` node: one open judge comment per judged question, or null when there are none. */
function seedJudgeComments(data: ParsedQAFile, createdAt: number) {
  const texts = judgeCommentsFor(data.items);
  const out: Record<string, Record<string, StoredComment>> = {};
  for (const [itemId, text] of Object.entries(texts)) {
    out[encodeKey(itemId)] = {
      [JUDGE_COMMENT_ID]: {
        authorId: JUDGE_AUTHOR_ID,
        authorName: data.judgeModel ? `${JUDGE_AUTHOR_NAME} (${data.judgeModel})` : JUDGE_AUTHOR_NAME,
        text,
        createdAt,
      },
    };
  }
  return Object.keys(out).length ? out : null;
}

export function subscribeToSession(
  sessionId: string,
  onUpdate: (state: SessionState) => void
): () => void {
  const sessionRef = ref(db, `sessions/${sessionId}`);
  // onValue's own return value detaches exactly this callback. The previous `off(sessionRef)`
  // detached every listener registered at the path, so two overlapping subscriptions to one doc
  // (a React strict-mode double mount, say) would take each other down.
  return onValue(sessionRef, (snapshot) => {
    const val = snapshot.val();
    if (val) {
      onUpdate({
        data: val.data,
        filename: val.filename ?? '',
        editedAnswers: decodeKeys(val.editedAnswers ?? {}),
        ratings: decodeKeys(val.ratings ?? {}),
        contextUrls: decodeKeys(val.contextUrls ?? {}),
        // Every session node written before these fields existed lacks them, so each defaults to an
        // empty map rather than being trusted to be present.
        //
        // `itemStatus` falls back to the `approvals` node it replaced, so a room approved before the
        // rename opens with those sign-offs intact instead of reading as though nobody had reviewed
        // anything. A session written before approval existed has neither node and opens with
        // everything ready and nothing approved — which is the right starting point.
        itemStatus: decodeKeys(val.itemStatus ?? mapLegacyApprovals(val.approvals)),
        // Only the section-keyed nodes are read. A session written before assignment moved from
        // questions to sections still holds item-keyed assignees/reviewers; those are obsolete and
        // left untouched rather than migrated, so such a session opens with every section
        // unassigned.
        sectionAssignees: decodeKeys(val.sectionAssignees ?? {}),
        sectionReviewers: decodeKeys(val.sectionReviewers ?? {}),
        projectAssignees: val.projectAssignees ?? {},
        // The obsolete nodes are still worth noticing. Their presence is the only evidence that a
        // room's blank assignment is stale data rather than work nobody has started, and such a room
        // carries no sectionAlgoVersion either (the stamp postdates the move), so the version check
        // alone cannot see it.
        hasLegacyItemAssignment:
          hasEntries(val.assignees) || hasEntries(val.reviewers),
        // Left undefined when the node predates the stamp, which is not the same as a known
        // mismatch: an unstamped room may well have been seeded by these very rules.
        sectionAlgoVersion:
          typeof val.sectionAlgoVersion === 'number' ? val.sectionAlgoVersion : undefined,
        comments: decodeComments(val.comments),
      });
    }
  });
}

/**
 * The overlay maps for one room, read once.
 *
 * What an export needs (`editedAnswers`, `ratings`, `contextUrls`) plus `itemStatus`, so a caller can
 * say how much of the project is signed off before it exports it. Not `SessionState`: there is no
 * document here, and the rest of a session — assignment, the algorithm stamp — is the open view's
 * business, not an exporter's.
 *
 * One-shot rather than `subscribeToSession`, because this is for somebody exporting a project they
 * have *not* opened, from the file loader. A listener would be a room joined and left for the length
 * of one click.
 *
 * Decoded through the same `decodeKeys`, and with the same `approvals` fallback, as the live
 * subscription — a room approved before the `itemStatus` rename must not export as though nobody had
 * reviewed it.
 */
export async function getSessionOverlays(sessionId: string): Promise<{
  editedAnswers: Record<string, string>;
  ratings: Record<string, number>;
  contextUrls: Record<string, string>;
  itemStatus: Record<string, ItemStatus>;
}> {
  const snapshot = await get(ref(db, `sessions/${sessionId}`));
  const val = snapshot.val() ?? {};
  return {
    editedAnswers: decodeKeys(val.editedAnswers ?? {}),
    ratings: decodeKeys(val.ratings ?? {}),
    contextUrls: decodeKeys(val.contextUrls ?? {}),
    itemStatus: decodeKeys(val.itemStatus ?? mapLegacyApprovals(val.approvals)),
  };
}

// ── Comments ──
//
//   sessions/<id>/comments/<encodeKey(item.id)>/<pushId> = {
//     authorId, authorName, authorPhoto, text, createdAt,
//     resolvedAt?, resolvedById?, resolvedByName?        // present only while resolved
//   }
//
// Inside the room rather than beside it, unlike `/presence`: comments change only when somebody acts,
// so riding `subscribeToSession` costs nothing extra, and they belong to the project for as long as it
// exists. Existing `sessions/$sessionId` rules cover them, so there is nothing new to deploy.

interface StoredComment {
  authorId?: string;
  authorName?: string;
  authorPhoto?: string | null;
  text?: string;
  createdAt?: unknown;
  resolvedAt?: unknown;
  resolvedById?: string;
  resolvedByName?: string;
}

/**
 * The raw `comments` node as item.id -> thread, oldest first. Entries too partial to draw (no text or no
 * author) are skipped rather than rendered blank.
 */
function decodeComments(raw: unknown): Record<string, QuestionComment[]> {
  const out: Record<string, QuestionComment[]> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [itemKey, thread] of Object.entries(raw as Record<string, Record<string, StoredComment>>)) {
    const list: QuestionComment[] = [];
    for (const [id, c] of Object.entries(thread ?? {})) {
      if (!c || typeof c.text !== 'string' || !c.authorId) continue;
      list.push({
        id,
        authorId: c.authorId,
        authorName: c.authorName || c.authorId,
        authorPhoto: c.authorPhoto ?? null,
        text: c.text,
        // A pending server timestamp is resolved locally to an estimate, so this is a number in practice;
        // 0 would only sort a malformed entry first.
        createdAt: typeof c.createdAt === 'number' ? c.createdAt : 0,
        resolved:
          typeof c.resolvedAt === 'number' && c.resolvedById
            ? { byId: c.resolvedById, byName: c.resolvedByName || c.resolvedById, at: c.resolvedAt }
            : undefined,
      });
    }
    // Push ids sort chronologically, so they break a tie between two comments in the same millisecond.
    list.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    if (list.length) out[decodeKey(itemKey)] = list;
  }
  return out;
}

export interface CommentAuthor {
  memberId: string;
  name: string;
  photoURL: string | null;
}

export function addComment(
  sessionId: string,
  itemId: string,
  author: CommentAuthor,
  text: string
): Promise<void> {
  // `push` returns a thenable reference rather than a Promise; settle it into one, as every other
  // writer here returns.
  return Promise.resolve(push(ref(db, `sessions/${sessionId}/comments/${encodeKey(itemId)}`), {
    authorId: author.memberId,
    authorName: author.name,
    authorPhoto: author.photoURL,
    text,
    createdAt: serverTimestamp(),
  })).then(() => undefined);
}

/**
 * Resolve a comment (`by` set) or reopen it (`by` null).
 *
 * A transaction that aborts on a missing node, not an `update`: RTDB creates what it updates, so
 * resolving a comment its author had just deleted would write back a ghost holding only the three
 * resolution fields — the same hazard `updateExistingDoc` guards against for `savedFiles`.
 */
export function setCommentResolved(
  sessionId: string,
  itemId: string,
  commentId: string,
  by: CommentAuthor | null
) {
  const node = ref(db, `sessions/${sessionId}/comments/${encodeKey(itemId)}/${commentId}`);
  return runTransaction(node, (current: StoredComment | null) => {
    if (current === null) return; // deleted meanwhile: abort, write nothing
    const { resolvedAt: _at, resolvedById: _id, resolvedByName: _name, ...open } = current;
    if (!by) return open;
    return { ...open, resolvedAt: serverTimestamp(), resolvedById: by.memberId, resolvedByName: by.name };
  });
}

export function deleteComment(sessionId: string, itemId: string, commentId: string) {
  return remove(ref(db, `sessions/${sessionId}/comments/${encodeKey(itemId)}/${commentId}`));
}

export function updateAnswer(sessionId: string, itemId: string, answer: string) {
  return update(ref(db, `sessions/${sessionId}/editedAnswers`), { [encodeKey(itemId)]: answer });
}

export function clearAnswer(sessionId: string, itemId: string) {
  return remove(ref(db, `sessions/${sessionId}/editedAnswers/${encodeKey(itemId)}`));
}

export function updateRating(sessionId: string, itemId: string, rating: number) {
  return update(ref(db, `sessions/${sessionId}/ratings`), { [encodeKey(itemId)]: rating });
}

export function clearRating(sessionId: string, itemId: string) {
  return remove(ref(db, `sessions/${sessionId}/ratings/${encodeKey(itemId)}`));
}

export function updateItemStatus(sessionId: string, itemId: string, status: ItemStatus) {
  return update(ref(db, `sessions/${sessionId}/itemStatus`), { [encodeKey(itemId)]: status });
}

/** Withdraw a sign-off. The item falls back to ready, or to unanswered if the AI left it blank. */
export function clearItemStatus(sessionId: string, itemId: string) {
  return remove(ref(db, `sessions/${sessionId}/itemStatus/${encodeKey(itemId)}`));
}

export function updateSectionAssignee(sessionId: string, sectionKey: string, memberId: string) {
  return update(ref(db, `sessions/${sessionId}/sectionAssignees`), {
    [encodeKey(sectionKey)]: memberId,
  });
}

export function clearSectionAssignee(sessionId: string, sectionKey: string) {
  return remove(ref(db, `sessions/${sessionId}/sectionAssignees/${encodeKey(sectionKey)}`));
}

export function updateSectionReviewer(sessionId: string, sectionKey: string, memberId: string) {
  return update(ref(db, `sessions/${sessionId}/sectionReviewers`), {
    [encodeKey(sectionKey)]: memberId,
  });
}

export function clearSectionReviewer(sessionId: string, sectionKey: string) {
  return remove(ref(db, `sessions/${sessionId}/sectionReviewers/${encodeKey(sectionKey)}`));
}

/**
 * Replace a project's owners with exactly `memberIds`.
 *
 * Written as one `update` of member-id keys rather than a `set` of the whole map, so that two leads
 * editing different owners at the same moment do not overwrite each other: every key either present
 * or explicitly `null` means the write says something definite about each owner it changes, and
 * nothing at all about any key added between the read and the write.
 */
export function setProjectAssignees(
  sessionId: string,
  memberIds: string[],
  previousMemberIds: string[]
) {
  const patch: Record<string, true | null> = {};
  for (const id of previousMemberIds) patch[id] = null;
  for (const id of memberIds) patch[id] = true;
  return update(ref(db, `sessions/${sessionId}/projectAssignees`), patch);
}

/**
 * When a team member is deleted from the bank, revert every reference to that member back to
 * unassigned across all active sessions.
 *
 * Covers all three places a `TeamMember.id` can appear: the per-section `sectionAssignees` and
 * `sectionReviewers`, and `projectAssignees` — which is the one keyed *by* member id rather than
 * holding it as a value, so it is matched on the key instead.
 *
 * Sessions opened before per-item assignment was removed can still hold `assignees`/`reviewers`
 * nodes naming this member. They are left alone: nothing reads them any more, so a stale id in
 * there is invisible rather than a ghost assignment.
 *
 * `itemStatus` is deliberately not touched. It holds only the literal "approved" and never a member
 * id, so there is no ghost reference in it to clear, and clearing it anyway would silently withdraw
 * sign-offs across every project because one person left the team. Revoking a departed member's
 * approvals is a defensible rule, but it needs the approver recorded alongside the status before it
 * can be done to the right items rather than to all of them.
 */
export async function revertAssignmentsForMember(memberId: string): Promise<void> {
  const snapshot = await get(ref(db, 'sessions'));
  const sessions = snapshot.val();
  if (!sessions) return;

  // Keys are already in their encoded form here, having come straight back from RTDB, so they are
  // spliced into the paths as-is.
  const updates: Record<string, null> = {};
  for (const [sessionId, session] of Object.entries(sessions as Record<string, any>)) {
    for (const [sectionKey, assigneeId] of Object.entries(session.sectionAssignees ?? {})) {
      if (assigneeId === memberId) {
        updates[`sessions/${sessionId}/sectionAssignees/${sectionKey}`] = null;
      }
    }
    for (const [sectionKey, reviewerId] of Object.entries(session.sectionReviewers ?? {})) {
      if (reviewerId === memberId) {
        updates[`sessions/${sessionId}/sectionReviewers/${sectionKey}`] = null;
      }
    }
    if (session.projectAssignees?.[memberId]) {
      updates[`sessions/${sessionId}/projectAssignees/${memberId}`] = null;
    }
  }

  if (Object.keys(updates).length > 0) {
    await update(ref(db), updates);
  }
}
