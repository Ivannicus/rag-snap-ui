export interface QAItem {
  id: string;
  question: string;
  answer: string;
  /**
   * Explicit section label, when the producer supplies one. Preferred over anything derived from
   * `id`. rag-cli calls this `source`; parseQAFile normalises both into this field.
   */
  section?: string;
  /**
   * The LLM judge's verdict on the AI answer, when the batch was judged (rag-snap's answer judge).
   * Absent on an unjudged file. Seeded into the room as the question's `judge` comment, which is
   * what the reviewer acts on; see lib/judge.ts.
   */
  judgment?: JudgeVerdict;
}

/**
 * One answer's verdict from the LLM judge, normalised by parseQAFile from rag-snap's `judgment`.
 *
 * Either `confidence` (a scored verdict) or `error` (the judge could not assess the row) is set, never
 * neither. No field is ever `undefined`: the doc is written to RTDB as-is, and RTDB refuses undefined.
 * The rating is not stored — it is derived from `confidence` by `judgeRatingFor`, as rag-snap derives it.
 */
export interface JudgeVerdict {
  /** 1–5. */
  confidence?: number;
  issues?: string[];
  comment?: string;
  error?: string;
  /** The confidence before rag-snap's consistency pass lowered it; set only when it did. */
  preConsistencyConfidence?: number;
}

/** One resolved section, real or inferred. `key` is what filters and grouping match on. */
export interface SectionInfo {
  key: string;
  label: string;
  /** True when we segmented by topic because the file carried no section signal. */
  inferred: boolean;
  count: number;
}

/** Resolved sections for a file, plus the item -> section lookup callers group by. */
export interface SectionMap {
  byItemId: Record<string, string>;
  sections: SectionInfo[];
}

/** An item as it appears on disk, before normalisation. */
export interface RawQAItem {
  id: string;
  question: string;
  answer: string;
  section?: string;
  /** rag-cli's name for the section label. */
  source?: string;
  /** rag-snap's judge verdict, untrusted until parseQAFile normalises it. */
  judgment?: unknown;
}

export interface QAFile {
  generated_at: string;
  model: string;
  /** rag-snap's run-level judge summary; present only on a judged run. */
  judge?: { model?: unknown };
  /** Some files use "results", spec says "result" — we handle both */
  results?: RawQAItem[];
  result?: RawQAItem[];
}

export interface ParsedQAFile {
  generated_at: string;
  model: string;
  items: QAItem[];
  /**
   * The model that judged the batch. Present exactly when the run was judged, which is what separates
   * "this question has no verdict because the judge failed on it" from "nothing was judged at all".
   * Empty when the run was judged but did not name its model.
   */
  judgeModel?: string;
}

/**
 * "answered" used to mean "the model produced an answer". Approval split that in two: an answer the
 * model produced is `ready`, and only a human clicking Approve makes it `approved`.
 */
export type FilterStatus = "all" | "approved" | "unanswered";

export interface Filters {
  status: FilterStatus;
  // "" = all sections; otherwise a SectionInfo.key (e.g. "1", "CP", "3~2", "inferred:4");
  // "assignee:<TeamMember.id>" / "reviewer:<TeamMember.id>" = the sections that member
  // is the assignee/reviewer of; "priority:<high|medium|low>" = the questions whose open judge
  // comment puts them at that LLM attention priority
  section: string;
  search: string;
}

export interface PersonFilterOption {
  value: string;
  label: string;
}

/** An LLM attention priority filter: `value` is "priority:high" | "priority:medium" | "priority:low". */
export interface PriorityFilterOption {
  value: string;
  label: string;
}

/**
 * The only per-item state that is ever stored.
 *
 * The workflow has three states, but two of them are derived: an item the AI left blank is
 * `unanswered`, an answered item that nobody has signed off is `ready`, and only the sign-off itself
 * needs recording. Storing "ready" as well would mean writing a value for every item in every
 * project at upload time, and would then have to be kept in step with edits that fill a blank.
 */
export type ItemStatus = "approved";

export interface SessionState {
  data: ParsedQAFile;
  filename: string;
  editedAnswers: Record<string, string>;
  ratings: Record<string, number>;
  /**
   * item.id -> URL. **Read-only**: the input that set these was removed from the question card, so
   * nothing writes this map any more. It is still seeded, decoded and exported, so URLs attached
   * before the removal keep their badge and their CSV column instead of silently disappearing.
   */
  contextUrls: Record<string, string>;
  /**
   * item.id -> "approved". Absent means ready (if answered) or unanswered (if blank).
   *
   * Stored under the `itemStatus` RTDB node, which replaced the boolean `approvals` node. A room
   * written before that rename still holds `approvals`, and `subscribeToSession` folds it in — the two
   * record the same fact, `"approved"` being a generalization of `true`, so no sign-off is lost to the
   * rename. See `mapLegacyApprovals` in `lib/session.ts`.
   */
  itemStatus: Record<string, ItemStatus>;
  /** TeamMember.id -> true. Project-level owners, set by a lead. Does not cascade to items. */
  projectAssignees: Record<string, true>;
  /** section key -> TeamMember.id. Either self-serve or assigned by a lead. */
  sectionAssignees: Record<string, string>;
  /**
   * section key -> TeamMember.id. Who reviews the section, independent of who answers it.
   *
   * These two are the only per-question-work assignment there is. Questions used to carry their own
   * `assignees`/`reviewers` maps as well, which meant one question could name a different owner than
   * the section it sits in, with nothing to say which of the two was meant. Work is handed out a
   * section at a time now, so a section-level choice is one value rather than a fan-out write to
   * every item in it.
   */
  sectionReviewers: Record<string, string>;
  /**
   * Which version of lib/sectioning.ts minted the keys the two maps above are stored against. Those
   * keys are algorithm output, so a session seeded under different rules keys its assignment to
   * sections this build does not produce. Undefined for a session written before the stamp existed.
   */
  sectionAlgoVersion?: number;
  /**
   * Whether the session still carries the obsolete item-keyed assignees/reviewers nodes. Set by
   * subscribeToSession from the raw snapshot; never written back. Rooms from before assignment moved
   * to sections predate sectionAlgoVersion too, so this is the only signal that their empty
   * assignment is data this build declines to read rather than work nobody has done.
   */
  hasLegacyItemAssignment?: boolean;
  /**
   * item.id -> that question's comment thread, oldest first. Read-only in `SessionState` terms: the
   * only seed is the LLM judge's comment (written by `ensureSession` from `QAItem.judgment`, not from
   * this map), and every change goes through the granular writers in lib/session.ts
   * (`addComment`, `setCommentResolved`, `deleteComment`) and comes back on the next snapshot.
   */
  comments: Record<string, QuestionComment[]>;
}

/**
 * One comment on one question: a critique to address, or a reviewer's reason for not approving.
 *
 * Stored at `sessions/<id>/comments/<encodeKey(item.id)>/<pushId>`. Author details are denormalized onto
 * the comment, so it still names whoever wrote it after they leave the team bank.
 */
export interface QuestionComment {
  /** The push id. Push ids sort by creation time, which is the tiebreak behind `createdAt`. */
  id: string;
  authorId: string;
  authorName: string;
  authorPhoto: string | null;
  text: string;
  /** Server time. */
  createdAt: number;
  /** Set while resolved; absent while open. Anyone may resolve or reopen. */
  resolved?: { byId: string; byName: string; at: number };
}

export interface TeamMember {
  id: string; // sanitized email, e.g. "alice@canonical_com"
  name: string;
  email: string;
  photoURL?: string;
}

/**
 * A saved doc without its questions and answers.
 *
 * This is what listing and watching the bank returns. The document lives at a sibling path, so a list
 * of fifty docs costs fifty short records rather than fifty full corpora — see `lib/savedFiles.ts`.
 * Fetch the document itself with `getSavedFile`, at the point someone actually opens one.
 */
export interface SavedFileMeta {
  id: string;
  filename: string;
  uploadedByName: string;
  uploadedByEmail: string;
  uploadedAt: number;
  /**
   * When this project was last exported, and by whom. Null on a project nobody has exported.
   *
   * Carried on the list metadata — not just on `ProjectMeta` for the dashboard — because the file
   * loader offers Remove beside each row, and whether the results were ever taken off the system is
   * exactly what someone about to remove one needs to know.
   */
  exportedAt: number | null;
  exportedBy: string | null;
  exportedByEmail: string | null;
}

export interface SavedFile extends SavedFileMeta {
  data: ParsedQAFile;
}

/**
 * Everything the dashboard needs about a project except its questions and answers.
 *
 * `itemCount` and `aiUnansweredIds` are the reason this type exists. The three status bands have to
 * sum to the project's item count, and deciding which items the AI left blank means running
 * `isUnanswered` over every answer — which would mean loading every project's full `data` into a
 * dashboard that may be showing thirty of them. Both are therefore computed once, when the file is
 * saved, and stored as metadata: a count and a list of short id strings, orders of magnitude smaller
 * than the answers they were derived from.
 */
export interface ProjectMeta {
  id: string;
  filename: string;
  uploadedByName: string;
  uploadedByEmail: string;
  uploadedAt: number;
  itemCount: number;
  /** Ids of items the AI left blank, as judged by `isUnanswered` at save time. */
  aiUnansweredIds: string[];
  /** ISO date string, or null when no due date has been set. */
  dueDate: string | null;
  /** Set once the project has been exported at least once; null before that. */
  exportedAt: number | null;
  exportedBy: string | null;
  exportedByEmail: string | null;
}

/**
 * The live overlay maps for one project, as the dashboard reads them.
 *
 * Deliberately excludes `data`, `contextUrls` and `sectionReviewers`: no band or badge on the
 * dashboard depends on them, and `data` is the payload this whole type exists to avoid transferring.
 * Every member here costs one live listener per project on screen, so a field earns its place by
 * being something the dashboard actually draws.
 *
 * `editedAnswers` carries answer text and is the one heavy member here. It is included because
 * without it a blank the AI left and a human has since filled cannot be told apart from one nobody
 * has touched — the difference between `ready` and `unanswered`. Only its keys are read.
 */
export interface ProjectOverlays {
  itemStatus: Record<string, ItemStatus>;
  editedAnswers: Record<string, string>;
  ratings: Record<string, number>;
  sectionAssignees: Record<string, string>;
  projectAssignees: Record<string, true>;
}

/** The three disjoint bands, plus the totals derived from them. */
export interface ProjectStats {
  itemCount: number;
  approved: number;
  ready: number;
  unanswered: number;
  /** Fraction 0–1 of items approved. 0 for an empty project rather than NaN. */
  approvedFraction: number;
  /** True once every item is approved. False for an empty project. */
  complete: boolean;
  /** Questions carrying a valid 1–5 star rating. */
  ratedCount: number;
  /** Sum of those ratings, so an average can be taken across projects without re-reading them. */
  ratingSum: number;
}

/** A project's dashboard row: its metadata, its live overlays, and the stats derived from both. */
export interface ProjectSummary {
  meta: ProjectMeta;
  overlays: ProjectOverlays;
  stats: ProjectStats;
}

/**
 * An exported project's index entry, under `archivedProjects/index/<pushId>`.
 *
 * Split from its payload so the completed list can be listed without transferring the archived
 * documents themselves. See `lib/archive.ts` for why.
 */
/**
 * Where a completed project's deal ended up, reported by hand after the export.
 *
 * `"submitted"` is the default rather than a stored value: an entry written before this existed, or one
 * nobody has reported on yet, has no `dealStatus` child at all — and an exported RFX that nobody has
 * closed is, by definition, submitted. The four others are the ways one closes. So there is nothing to
 * migrate and no such thing as an entry with no status.
 *
 * `"won"` and `"lost"` keep the values an earlier build stored, so outcomes reported then still read.
 * That build's `"pending"` is folded into `"submitted"` on read (`toDealStatus`).
 */
export type DealStatus = "submitted" | "won" | "lost" | "no-decision" | "no-bid";

export interface ArchivedProjectMeta {
  id: string;
  filename: string;
  exportedBy: string;
  exportedByEmail: string;
  exportedAt: number;
  itemCount: number;
  /** The `savedFiles` id this was exported from. May no longer exist. */
  sourceSessionId: string;
  /** Always resolved — `listArchivedProjects` defaults a missing child to `"submitted"`. */
  dealStatus: DealStatus;
}

/** The heavy half of an archive entry, under `archivedProjects/payloads/<pushId>`. */
export interface ArchivedProjectPayload {
  data: ParsedQAFile;
  editedAnswers: Record<string, string>;
}

export interface RfpRecord {
  id: string;
  question: string;
  answer: string;
  source: string;
  rfpDate: string;
  importedAt: number;
}
