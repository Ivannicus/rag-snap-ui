"use client";

import { useState, useMemo, useEffect, useLayoutEffect, useCallback, useRef } from "react";
import type { ChangeEvent } from "react";
import Header from "@/components/Header";
import Sidebar from "@/components/Sidebar";
import type { ActiveView } from "@/components/Header";
import RfpDatabaseView from "@/components/RfpDatabaseView";
import AdminView from "@/components/AdminView";
import OverviewView from "@/components/OverviewView";
import NewProjectModal, { type NewProjectValues } from "@/components/NewProjectModal";
import FilterBar from "@/components/FilterBar";
import SectionGroup from "@/components/SectionGroup";
import { groupBySection, questionState, sectionKeyOf } from "@/lib/utils";
import { resolveSections, SECTION_ALGO_VERSION } from "@/lib/sectioning";
import {
  ensureSession,
  newSessionState,
  subscribeToSession,
  updateAnswer,
  clearAnswer,
  updateRating,
  clearRating,
  updateItemStatus,
  clearItemStatus,
  updateSectionAssignee,
  clearSectionAssignee,
  updateSectionReviewer,
  clearSectionReviewer,
  // Aliased past the React setter of the same name below. The state setter and the RTDB writer are
  // both called `setProjectAssignees`, and the collision is exactly where a wrong one would be silent.
  setProjectAssignees as writeProjectAssignees,
  addComment,
  setCommentResolved,
  deleteComment,
} from "@/lib/session";
import { ownerIdsFrom } from "@/lib/projects";
import { getSavedFile, removeSavedFile, renameSavedFile, setDueDate } from "@/lib/savedFiles";
import { createProject, readJsonFile } from "@/lib/newProject";
import { findMemberByEmail, subscribeToTeamMembers } from "@/lib/teamBank";
import { subscribeToAdmins, type AdminGrant } from "@/lib/admins";
import {
  claimEditing,
  livePresence,
  publishPresence,
  releaseEditing,
  samePresence,
  serverNow,
  subscribeToPresence,
  SWEEP_MS,
  thisTabId,
  type PresenceEditor,
  type PresenceMap,
  type PresenceSnapshot,
  type PresenceUser,
} from "@/lib/presence";
import {
  loadViewState,
  saveViewState,
  EMPTY_VIEW_STATE,
  type DocViewState,
} from "@/lib/expansion";
import type {
  ParsedQAFile,
  Filters,
  ItemStatus,
  QAItem,
  SessionState,
  TeamMember,
  PersonFilterOption,
  PriorityFilterOption,
  QuestionComment,
} from "@/lib/types";
import {
  JUDGE_PRIORITIES,
  JUDGE_PRIORITY_LABEL,
  openJudgePriority,
  type JudgePriority,
} from "@/lib/judge";

const DEFAULT_FILTERS: Filters = { status: "all", section: "", search: "" };

/**
 * Read `filters.section` as a person filter, or null when it names a section instead.
 *
 * The one field carries both kinds of selection: a section key, or "assignee:<memberId>" /
 * "reviewer:<memberId>". Section keys are not ours to constrain — an explicit label out of the source
 * file is arbitrary text — so a document with a section literally called "assignee:2" would otherwise
 * be read as a person filter and never show its own questions. Checking the real keys first means a
 * section always wins the name it actually has; a person filter only has to avoid colliding with a
 * section that exists in the file being viewed.
 */
function parsePersonFilter(
  section: string,
  sectionKeys: Set<string>
): { roleKind: "assignee" | "reviewer"; memberId: string } | null {
  if (sectionKeys.has(section)) return null;
  for (const roleKind of ["assignee", "reviewer"] as const) {
    const prefix = `${roleKind}:`;
    if (section.startsWith(prefix)) {
      return { roleKind, memberId: section.slice(prefix.length) };
    }
  }
  return null;
}

/**
 * Read `filters.section` as an LLM attention priority filter ("priority:high" etc.), or null.
 *
 * Shares the one dropdown value with sections and people, so — as with `parsePersonFilter` — a real
 * section key always wins the name it has.
 */
function parsePriorityFilter(section: string, sectionKeys: Set<string>): JudgePriority | null {
  if (sectionKeys.has(section) || !section.startsWith("priority:")) return null;
  const level = section.slice("priority:".length);
  return (JUDGE_PRIORITIES as readonly string[]).includes(level) ? (level as JudgePriority) : null;
}

/**
 * Shallow value equality for the overlay maps.
 *
 * Every remote snapshot arrives as freshly built objects, so applying one unconditionally would
 * re-render every card even when nothing changed. Comparing values lets an echo of our own write
 * settle without a render.
 */
function sameMap<T>(a: Record<string, T>, b: Record<string, T>): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((key) => a[key] === b[key]);
}

/** Point the address bar at a doc without navigating, which a static export cannot do. */
function syncDocParam(id: string) {
  const url = new URL(window.location.href);
  if (url.searchParams.get("doc") === id) return;
  url.searchParams.set("doc", id);
  window.history.replaceState(null, "", url.toString());
}

/** Drop the doc from the address bar, so a reload does not try to reopen what was just removed. */
function clearDocParam() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("doc")) return;
  url.searchParams.delete("doc");
  window.history.replaceState(null, "", url.toString());
}

/**
 * A project waiting to be given a due date and a team.
 *
 * Carries a filename rather than a `File`, because the only thing the flow ever needed from the picked
 * file was its name, and the snap handoff has no `File` at all — its batch arrives over postMessage.
 */
interface PendingProject {
  filename: string;
  data: ParsedQAFile;
  /**
   * Set when the record is already in the bank and this is configuration rather than creation.
   *
   * That is the handoff: it saves on accept so it can ACK the snap straight away, and only then asks
   * for a due date and a team. Absent for the file-picker paths, where submitting is what creates the
   * record.
   */
  existingDocId?: string;
}

interface Props {
  initialState?: SessionState;
  /**
   * Open the project setup modal on mount, for a record that already exists.
   *
   * The snap handoff's entry point. `ImportHandoff` has already saved the batch and ACKed the sender by
   * the time this shell mounts, so what is left is the configuration step — and deliberately only that:
   * the document is **not** loaded until submit, because owners have to go into the session seed and
   * `ensureSession` aborts against a room that already exists.
   */
  initialProjectSetup?: PendingProject & { existingDocId: string };
  userEmail?: string;
  onSignOut?: () => void;
}

export default function AppShell({
  initialState,
  initialProjectSetup,
  userEmail,
  onSignOut,
}: Props) {
  const [data, setData] = useState<ParsedQAFile | null>(() => initialState?.data ?? null);
  const [filename, setFilename] = useState<string | null>(() => initialState?.filename ?? null);
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [darkMode, setDarkMode] = useState(false);
  const [editedAnswers, setEditedAnswers] = useState<Record<string, string>>(
    () => initialState?.editedAnswers ?? {}
  );
  const [ratings, setRatings] = useState<Record<string, number>>(
    () => initialState?.ratings ?? {}
  );
  const [contextUrls, setContextUrls] = useState<Record<string, string>>(
    () => initialState?.contextUrls ?? {}
  );
  // item.id -> "approved". Present means approved; there is no other member, so an absent id is
  // "ready" when the answer has text and "unanswered" when it does not.
  const [itemStatus, setItemStatus] = useState<Record<string, ItemStatus>>(
    () => initialState?.itemStatus ?? {}
  );
  // item.id -> comment thread. Written only through the RTDB writers below and read back from the
  // snapshot: RTDB applies a local write to the local cache at once, so a new comment appears without
  // an optimistic copy here, and there is no second version of a thread to keep in step.
  const [comments, setComments] = useState<Record<string, QuestionComment[]>>(
    () => initialState?.comments ?? {}
  );
  // Keyed by section, not by question — questions are not individually assignable.
  const [sectionAssignees, setSectionAssignees] = useState<Record<string, string>>(
    () => initialState?.sectionAssignees ?? {}
  );
  const [sectionReviewers, setSectionReviewers] = useState<Record<string, string>>(
    () => initialState?.sectionReviewers ?? {}
  );
  // The open project's owners. The inspector needs them because a project's owners are the only people
  // its sections may be handed to — see `assignableMembers` — and since the header's team panel now
  // edits that roster, this view *writes* the map as well as reading it.
  //
  // Two writers on one node is safe by construction, not by luck: `setProjectAssignees` is a per-key
  // merge patch, writing each id as `true` or an explicit `null`, so this view and the dashboard
  // changing different owners at the same moment say nothing about each other's keys.
  const [projectAssignees, setProjectAssignees] = useState<Record<string, true>>(
    () => initialState?.projectAssignees ?? {}
  );
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>([]);
  // Who holds admin power, keyed by `TeamMember.id`. See `lib/admins.ts`. Null until the first snapshot,
  // so the Admin tab can tell "nobody is an admin yet" from "not loaded yet".
  const [admins, setAdmins] = useState<Record<string, AdminGrant> | null>(null);
  // Which cards are expanded and which sections are collapsed. Held here rather than inside each
  // card or section so it survives the remount a doc switch or a filter change causes, and so it
  // can be restored for the doc being opened.
  //
  // Held as the doc it belongs to plus its state, so a stale entry cannot be applied to the wrong
  // doc: a switch renders with `override.docId` still pointing at the previous doc, and the value
  // below falls back to the incoming doc's stored view for that render.
  const [override, setOverride] = useState<{ docId: string | null; state: DocViewState } | null>(
    null
  );
  // A doc's session id is its saved-file id, so this doubles as session identity: opening the same
  // doc always joins the same room instead of minting a new random session.
  const [docId, setDocId] = useState<string | null>(null);
  // The dashboard is where a lead starts: which projects exist and who is on them is the question you
  // have before you have a document open, so it is the landing view rather than the inspector.
  //
  // Except when a document is already in hand. `initialState` means this shell was mounted around a
  // specific batch — the import handoff — and the reader's question is about that batch, not about the
  // portfolio. Landing on the dashboard there hides the very thing the mount was for.
  const [activeView, setActiveView] = useState<ActiveView>(
    initialState ? "inspector" : "overview"
  );
  const [hasVisitedDatabase, setHasVisitedDatabase] = useState(false);
  const [hasVisitedAdmin, setHasVisitedAdmin] = useState(false);
  // Tracks the mount-once rule below, so it starts true only when the dashboard is the landing view.
  // Starting it unconditionally true mounted `OverviewView` — and issued its project-list read — even
  // for a mount that goes straight to the inspector and may never show the dashboard at all.
  const [hasVisitedOverview, setHasVisitedOverview] = useState(!initialState);
  // Bumped on each entry to the dashboard. Its project list is read one-shot rather than watched, so
  // this is what picks up projects added or exported elsewhere without a reload.
  const [overviewRefreshKey, setOverviewRefreshKey] = useState(0);
  // The project whose document is being fetched from a dashboard click, so its card can say so.
  const [openingProjectId, setOpeningProjectId] = useState<string | null>(null);
  // Set when something that should have persisted did not. Without this the UI shows the change as
  // though it saved, because local state is updated independently of the write.
  const [errorNotice, setErrorNotice] = useState<{ title: string; message: string } | null>(null);
  // Opening a doc named in the URL takes a fetch, so between mount and that settling the view is
  // neither empty nor loaded. "missing" is a link whose doc is gone, which needs saying out loud —
  // it used to be indistinguishable from having opened nothing at all.
  const [sharedDocState, setSharedDocState] = useState<"none" | "loading" | "missing">("none");

  // ── Creating a project ──
  //
  // Owned here rather than in either view because two places start the same flow: the dashboard's New
  // project button and the Projects dropdown in the header. The shell is the only parent they share, so
  // it holds the one file input and renders the one modal.
  //
  // The file is staged already *parsed* — a file that cannot be read is refused before anybody is asked
  // to give it a due date and a team. Non-null is what opens the modal.
  const newProjectInputRef = useRef<HTMLInputElement>(null);
  const [pendingProject, setPendingProject] = useState<PendingProject | null>(
    () => initialProjectSetup ?? null
  );
  const [creatingProject, setCreatingProject] = useState(false);
  // Reported inside the modal, not through `showError`: the modal stays open so the file can be
  // changed, and `.write-toast` is z-index 100 against `.p-modal`'s 150, so a toast would be behind it.
  const [createError, setCreateError] = useState<string | null>(null);

  // One notification for the whole app. Stable, so callbacks that take it do not churn.
  const showError = useCallback((title: string, message: string) => {
    setErrorNotice({ title, message });
  }, []);

  // Mirrors docId for the URL-open effect below, which needs to know whether a doc has been opened
  // since its fetch started, but must not re-run when that changes.
  const docIdRef = useRef<string | null>(null);
  useEffect(() => {
    docIdRef.current = docId;
  }, [docId]);

  // Mirrors `itemStatus` for the edit handlers, which need to know whether a question was approved
  // before its answer changed without taking a render to find out. Kept in step by every writer
  // below and by the remote-snapshot effect.
  const itemStatusRef = useRef<Record<string, ItemStatus>>({});
  useEffect(() => {
    itemStatusRef.current = itemStatus;
  }, [itemStatus]);

  // How this doc was last left, read back from localStorage. Derived rather than restored through an
  // effect: a doc switch has the incoming doc's view ready in the same render that changes `docId`,
  // so there is no frame showing the outgoing doc's open cards and no state to keep in step.
  const storedViewState = useMemo(
    () => (docId ? loadViewState(docId) : EMPTY_VIEW_STATE),
    [docId]
  );

  // What is actually open: this session's toggles if they belong to the doc on screen, else what was
  // stored for it. Closing a doc goes back to the defaults, since `loadViewState` is not consulted
  // without an id.
  const viewState = override?.docId === docId ? override.state : storedViewState;

  /**
   * Record a change to what is open.
   *
   * Persisted per doc on every change rather than on unload — there is no reliable moment to save on
   * the way out of a static page, and the writes are one small key each.
   */
  const commitViewState = useCallback(
    (next: DocViewState) => {
      setOverride({ docId, state: next });
      // No doc id means the postMessage import path, which has no identity to file this under. The
      // toggles still work for the visit, they just are not remembered.
      if (docId) saveViewState(docId, next);
    },
    [docId]
  );

  /** Open or close one card. */
  const handleSetExpanded = useCallback(
    (id: string, open: boolean) => {
      const expandedQuestions = { ...viewState.expandedQuestions };
      if (open) expandedQuestions[id] = true;
      else delete expandedQuestions[id];
      commitViewState({ ...viewState, expandedQuestions });
    },
    [commitViewState, viewState]
  );

  /**
   * Show or hide one section's questions.
   *
   * Only the section's own key moves. The cards' expansion is a separate set, so collapsing a
   * section hides whatever was open inside it and expanding it again brings that back unchanged.
   */
  const handleSetSectionOpen = useCallback(
    (sectionKey: string, open: boolean) => {
      const collapsedSections = { ...viewState.collapsedSections };
      if (open) delete collapsedSections[sectionKey];
      else collapsedSections[sectionKey] = true;
      commitViewState({ ...viewState, collapsedSections });
    },
    [commitViewState, viewState]
  );

  // Per-view scroll position, restored when switching back
  const scrollPositions = useRef<Record<ActiveView, number>>({
    overview: 0,
    inspector: 0,
    database: 0,
    admin: 0,
  });

  // The previous view is read from state rather than from a `setActiveView` updater. React treats
  // updaters as pure and may re-invoke them, so bumping the refresh key inside one meant a single
  // switch into the dashboard could re-read the project list twice.
  const handleChangeView = useCallback(
    (view: ActiveView) => {
      if (view === activeView) return;
      scrollPositions.current[activeView] = window.scrollY;
      // Re-read the project list on each arrival, so the dashboard is never showing a list from
      // before the file that was just loaded, exported or removed.
      if (view === "overview") setOverviewRefreshKey((key) => key + 1);
      // Mount each secondary view on first visit, then keep it mounted (never unmount again), so its
      // subscriptions and scroll position survive switching away. Latched here rather than in an
      // effect on `activeView`: this is the only route to either view — the `?doc=` link goes to the
      // inspector, which is always mounted — so an effect was a second render's worth of work to
      // learn what this call already knows.
      if (view === "database") setHasVisitedDatabase(true);
      if (view === "admin") setHasVisitedAdmin(true);
      if (view === "overview") setHasVisitedOverview(true);
      setActiveView(view);
    },
    [activeView]
  );

  // Restore the new view's scroll position after the DOM updates, before paint
  useLayoutEffect(() => {
    window.scrollTo(0, scrollPositions.current[activeView]);
  }, [activeView]);

  // Sync Vanilla dark theme class on <html>
  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) root.classList.add("is-dark");
    else root.classList.remove("is-dark");
  }, [darkMode]);

  // Load the persisted dark mode preference. It cannot be read in the initial state: this page is
  // prerendered as static HTML, so the first client render has to match markup produced without a
  // localStorage to consult. That makes this the one legitimate synchronous setState on mount.
  useEffect(() => {
    const stored = localStorage.getItem("darkMode");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- hydration-safe read of a stored preference
    if (stored === "true") setDarkMode(true);
  }, []);

  // Subscribe to the global team member bank
  useEffect(() => {
    return subscribeToTeamMembers(setTeamMembers);
  }, []);

  // Subscribed here rather than in the Admin tab, because the gated buttons live in every view.
  useEffect(() => {
    // A refused read — most likely the rules introducing `/admins` are not deployed — leaves everyone a
    // non-admin, which fails closed: the Admin tab stays hidden and every gated control disabled.
    return subscribeToAdmins(setAdmins, (error) => console.error("Admins could not be loaded:", error));
  }, []);

  /**
   * The signed-in user's team-bank entry, or null before it arrives (or if they are not in the bank).
   *
   * Approving is the section reviewer's to do, so the cards need to know which `TeamMember.id` "me"
   * is. Through `findMemberByEmail`, which `OverviewView` also calls — this used to be a copy of the
   * same `find` in each of the two views, and two places for "which member am I" is one too many.
   */
  const me = useMemo(() => findMemberByEmail(teamMembers, userEmail), [teamMembers, userEmail]);

  /**
   * Whether the signed-in user holds admin power. False until both the team bank and the admins map
   * have arrived, so gated controls start disabled and enable a moment later rather than the reverse —
   * the same order `myMemberId` gives the approve button.
   */
  const isAdmin = Boolean(me && admins?.[me.id]);

  /**
   * Who this project's sections may be handed to: its owners, and nobody else.
   *
   * Work flows through the project, not around it. A lead puts people on a project from the dashboard
   * (`projectAssignees`), and the section pickers in here offer exactly that set — so a section cannot
   * name somebody who is not on the project at all, which used to be possible and said nothing about
   * which of the two was wrong.
   *
   * **An unowned project has nobody to give its sections to**, deliberately: the list is empty until a
   * lead assigns owners, the same way an unreviewed section has nobody who can approve it. Falling back
   * to the whole bank would quietly undo the restriction on precisely the projects nobody has staffed.
   *
   * Filtered from `teamMembers` rather than built from the id map, so the order matches the bank and a
   * stale owner id — someone assigned and then removed from the bank — resolves to nothing instead of a
   * blank row. It stays the *full* bank that goes to `SectionGroup` alongside this: turning an id into a
   * name has to keep working for people this list excludes.
   */
  const assignableMembers = useMemo(
    // Truthiness, not `=== true`, matching `ownerIdsOf` on the dashboard: the two must agree about who
    // owns a project, and a strict comparison here would silently disagree with the dashboard's own list
    // over anything but a literal boolean.
    () => teamMembers.filter((m) => Boolean(projectAssignees[m.id])),
    [teamMembers, projectAssignees]
  );

  /**
   * Say so when a room's assignment was keyed under different sectioning rules than this build uses.
   *
   * Section keys are algorithm output, so a room seeded by another version keys its assignees and
   * reviewers to sections this build does not produce. Nothing here can repair that — the sections
   * those names were put against no longer exist — but the alternative is a file that reads as though
   * nobody was ever assigned to anything, which is the wrong thing for someone to conclude.
   *
   * Two ways a room can be in this state, and the second is the one that actually reaches users:
   *
   *  - It was seeded under a different SECTION_ALGO_VERSION, and still holds section-keyed assignment
   *    that no longer matches any section.
   *  - It predates the move from per-question to per-section assignment, so it holds the obsolete
   *    item-keyed nodes this build does not read. Those rooms carry no version stamp at all — it
   *    postdates them — so the version check alone would let the most common case through silently.
   *
   * Only worth saying when there is assignment to lose, and only once per room.
   */
  const mismatchWarnedFor = useRef<string | null>(null);
  const reportAlgoMismatch = useCallback(
    (state: SessionState) => {
      const { sectionAlgoVersion: stored } = state;
      const staleKeys =
        // Undefined means the room predates the stamp, which on its own is not evidence of a
        // mismatch: an unstamped room may well have been seeded by these very rules.
        stored !== undefined &&
        stored !== SECTION_ALGO_VERSION &&
        (Object.keys(state.sectionAssignees).length > 0 ||
          Object.keys(state.sectionReviewers).length > 0);
      if (!staleKeys && state.hasLegacyItemAssignment !== true) return;
      const room = docIdRef.current;
      if (mismatchWarnedFor.current === room) return;
      mismatchWarnedFor.current = room;
      showError(
        "Section assignments could not be matched up",
        "This file was shared using an older version of the app, which recorded assignments against a different breakdown of the questions. The assignees and reviewers saved then do not line up with the sections shown here, so every section starts unassigned. Assign them again to bring this file up to date."
      );
    },
    [showError]
  );

  /**
   * Apply a remote snapshot.
   *
   * There is no echo suppression: every snapshot is applied, including the echo of our own write.
   * That is safe because RTDB reflects local writes in local snapshots before the server confirms
   * them, so an echo can never carry a value older than what we already hold, and because writes
   * are per field, so an echo for one item cannot clobber another. `sameMap` keeps the no-op echoes
   * from causing renders.
   *
   * Doc content is immutable within a session and is set by whoever opened the doc, so `data` and
   * `filename` are only adopted when we have none. That covers a tab that joined by URL with
   * nothing loaded, without letting a snapshot replace the doc under an open one.
   */
  const applyRemoteState = useCallback((state: SessionState) => {
    if (state.data) setData((prev) => prev ?? state.data);
    if (state.filename) setFilename((prev) => prev ?? state.filename);
    setEditedAnswers((prev) => (sameMap(prev, state.editedAnswers) ? prev : state.editedAnswers));
    setRatings((prev) => (sameMap(prev, state.ratings) ? prev : state.ratings));
    setContextUrls((prev) => (sameMap(prev, state.contextUrls) ? prev : state.contextUrls));
    setItemStatus((prev) => (sameMap(prev, state.itemStatus) ? prev : state.itemStatus));
    setSectionAssignees((prev) =>
      sameMap(prev, state.sectionAssignees) ? prev : state.sectionAssignees
    );
    setSectionReviewers((prev) =>
      sameMap(prev, state.sectionReviewers) ? prev : state.sectionReviewers
    );
    setProjectAssignees((prev) =>
      sameMap(prev, state.projectAssignees) ? prev : state.projectAssignees
    );
    // Compared by value: `sameMap` is shallow, and every snapshot decodes fresh thread arrays, so it
    // would see a change in any room with a comment in it on every snapshot of anything at all.
    setComments((prev) =>
      JSON.stringify(prev) === JSON.stringify(state.comments) ? prev : state.comments
    );
    reportAlgoMismatch(state);
  }, [reportAlgoMismatch]);

  // One listener per doc. Keying the effect on docId makes React tear the previous listener down
  // before attaching the next one, so a doc switch cannot leave the old room subscribed. The
  // `active` flag is belt and braces: even if a snapshot were already queued when the listener was
  // detached, it cannot land in the newly opened doc's state.
  useEffect(() => {
    if (!docId) return;
    let active = true;
    const unsubscribe = subscribeToSession(docId, (state) => {
      if (active) applyRemoteState(state);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [docId, applyRemoteState]);

  // ── Live presence, and the one-editor-per-question lock ──
  //
  // Who has which question's editor open. See `lib/presence.ts` for the transport. What lives here is
  // the signed-in user's identity bound into two callbacks, and the live map of everyone else.
  //
  // The cards hold their own presence, one per open editor, rather than this shell holding one slot:
  // a user can have two cards' editors open at once, and each must hold its own lock for exactly as
  // long as that editor is open.

  const meId = me?.id;
  const meName = me?.name;
  const mePhoto = me?.photoURL ?? null;

  // Take the lock before the editor opens. With no doc, or before the team bank has said who "me" is,
  // there is nothing to claim against and editing is let through, as it was before there was a lock.
  //
  // Resolves to the claim's release, or null when somebody else holds the lock. The card calls the
  // release only when it ends up not opening the editor after all; once it does open, the published
  // presence owns the same entry and its teardown removes it.
  const handleClaimEditing = useCallback(
    (id: string): Promise<(() => void) | null> => {
      if (!docId || !meId || !meName) return Promise.resolve(() => {});
      return claimEditing(docId, id, { memberId: meId, name: meName, photoURL: mePhoto }).then(
        (claimed) => (claimed ? () => releaseEditing(docId, id) : null)
      );
    },
    [docId, meId, meName, mePhoto]
  );

  // Hold it while the editor is open; the returned teardown releases it. Not gated on the inspector
  // being visible: an editor left open behind the dashboard is still open, and dropping the lock there
  // would let somebody else in to a box this user comes back to mid-draft.
  const handlePublishEditing = useCallback(
    (id: string): (() => void) => {
      if (!docId || !meId || !meName) return () => {};
      return publishPresence(docId, id, { memberId: meId, name: meName, photoURL: mePhoto });
    },
    [docId, meId, meName, mePhoto]
  );

  // The latest snapshot, stale entries and all. A ref, because staleness depends on when it is read:
  // the sweep below re-reads it on a timer without a new snapshot arriving.
  const presenceSnapshot = useRef<{ docId: string; snapshot: PresenceSnapshot } | null>(null);
  // The live map, tagged with the doc it belongs to (as `override` is) so a previous doc's editors are
  // never drawn onto the next doc's question ids during a switch.
  const [presence, setPresence] = useState<{ docId: string; editors: PresenceMap } | null>(null);

  // Re-derive the live map from the last snapshot, and set it only when somebody actually arrived or
  // left. Heartbeats change only timestamps, and an unguarded set would re-render the whole inspector
  // every few seconds while anyone was editing.
  const refreshPresence = useCallback(() => {
    const latest = presenceSnapshot.current;
    if (!latest) return;
    const editors = livePresence(latest.snapshot, serverNow());
    setPresence((prev) =>
      prev && prev.docId === latest.docId && samePresence(prev.editors, editors)
        ? prev
        : { docId: latest.docId, editors }
    );
  }, []);

  useEffect(() => {
    if (!docId) return;
    const unsubscribe = subscribeToPresence(docId, (snapshot) => {
      presenceSnapshot.current = { docId, snapshot };
      refreshPresence();
    });
    return () => {
      unsubscribe();
      presenceSnapshot.current = null;
    };
  }, [docId, refreshPresence]);

  const docPresence = presence && presence.docId === docId ? presence.editors : null;

  // Expire editors whose tab died without `onDisconnect` reaching the server (a dropped network rather
  // than a closed tab). Only while somebody is shown: a stale entry never becomes live again without a
  // fresh heartbeat, and that arrives as a snapshot, so an empty map has nothing left to sweep.
  const presenceShown = docPresence !== null && Object.keys(docPresence).length > 0;
  useEffect(() => {
    if (!presenceShown) return;
    const interval = setInterval(refreshPresence, SWEEP_MS);
    return () => clearInterval(interval);
  }, [presenceShown, refreshPresence]);

  // What the cards draw for other tabs: every editor but this tab. My own avatar on this tab's open
  // editor is drawn from `myPresence` below instead — straight away, without waiting on the round trip —
  // and labelled as me. Keeping this tab out of the map is what keeps its own lock from locking it out.
  //
  // This *tab*, not this person: my own second tab stays in the map, so it locks this one exactly as a
  // colleague would. Filtering on `memberId` is what let one user's two tabs both into the same answer.
  const questionEditors = useMemo(() => {
    const tab = thisTabId();
    const out: Record<string, PresenceEditor[]> = {};
    for (const [questionId, editors] of Object.entries(docPresence ?? {})) {
      const others = editors.filter((editor) => editor.tabId !== tab);
      if (others.length) out[questionId] = others;
    }
    return out;
  }, [docPresence]);

  const myPresence = useMemo<PresenceUser | undefined>(
    () => (meId && meName ? { memberId: meId, name: meName, photoURL: mePhoto } : undefined),
    [meId, meName, mePhoto]
  );

  function toggleDark() {
    setDarkMode((d) => {
      localStorage.setItem("darkMode", String(!d));
      return !d;
    });
  }

  /**
   * Open a doc, replacing whatever was open.
   *
   * Switching docs means switching rooms, so session identity is repointed here. Setting `docId`
   * changes the subscription effect's dependency, which tears down the previous doc's listener
   * before the next one attaches, and every subsequent write is addressed to the new id. Both used
   * to leak: the maps were cleared but the id was left alone, so edits to the new doc landed in the
   * previous doc's node.
   */
  const clearOverlays = useCallback(() => {
    setFilters(DEFAULT_FILTERS);
    setEditedAnswers({});
    setRatings({});
    setContextUrls({});
    setItemStatus({});
    itemStatusRef.current = {};
    setSectionAssignees({});
    setSectionReviewers({});
    setProjectAssignees({});
    setComments({});
  }, []);

  /**
   * Open a document that is already in the bank, and seed its room.
   *
   * Deliberately does **no saving** — every caller hands it a doc that is already stored, so the id it
   * is given is the one thing it must not invent. `initialOwnerIds` is for a project created a moment
   * ago with its team already chosen: it goes into the *seed*, because `ensureSession`'s transaction
   * aborts against a node that already exists, so writing `projectAssignees` separately beforehand
   * would leave the room with no data, no filename and no `sectionAlgoVersion`. Empty for every other
   * caller, which is every project that is not brand new.
   */
  const handleLoad = useCallback((
    loaded: ParsedQAFile,
    name: string,
    loadedDocId: string,
    initialOwnerIds: string[] = []
  ) => {
    setData(loaded);
    setFilename(name);
    // Only when this is a *different* doc. Re-opening the doc already on screen — which is what clicking
    // it on the dashboard does, and the obvious way to go and look at a project you just assigned owners
    // to — used to wipe every overlay with nothing to put them back: `setDocId` bails out on an unchanged
    // value, so the subscription effect does not re-run, and `onValue` has already delivered its initial
    // snapshot and has no *change* to re-send. Owners, approvals and section assignees all read empty
    // until somebody else wrote something. The overlays already on screen belong to this doc, so there is
    // nothing to clear.
    if (docIdRef.current !== loadedDocId) clearOverlays();
    setDocId(loadedDocId);
    syncDocParam(loadedDocId);
    // A doc is open, so whatever the URL was doing is finished. Clearing it here rather than only in
    // the effect below keeps a stale "file no longer available" notice from resurfacing later, when
    // the reader loads a file and then closes it again.
    setSharedDocState("none");

    // Seed the room for whoever opens this doc first. Existing sessions are left untouched, and
    // their overlays arrive through the subscription a moment later.
    //
    // The failure is reported rather than discarded. The doc opens and stays editable either way, so
    // there is nothing here for the person who loaded it to fix — but the seed is what carries this
    // doc into its room, and discarding the news that it failed is what let someone hand out a share
    // link that could only ever open onto nothing.
    ensureSession(loadedDocId, newSessionState(loaded, name, initialOwnerIds)).catch(() =>
      showError(
        "Live sharing may not be ready",
        "This file is open and your changes are kept, but the shared session for it could not be started. People opening the share link may not see your edits until you reload this page."
      )
    );
  }, [clearOverlays, showError]);

  /**
   * Open the doc named in the URL.
   *
   * The content comes from the saved-file bank, not from the room. Those are two different nodes and
   * only one of them is certain to exist: subscribing and waiting for a snapshot meant that a link to
   * a doc whose room had never been seeded — because that write failed, or because the doc predates
   * rooms — showed "No file loaded" indefinitely, under a banner announcing a live session. Fetching
   * the content instead makes the link answerable from the doc itself, and routing it through
   * `handleLoad` seeds the room on the way in, so following such a link repairs the gap rather than
   * waiting on it.
   *
   * The view switches to the inspector up front, before the fetch resolves, rather than on success.
   * A link names one document, so the inspector is where the reader is going whatever comes back —
   * and `sharedDocState`'s "loading" and "missing" messages render inside the inspector, so leaving
   * the dashboard up until success meant a dead link said nothing at all.
   *
   * `setActiveView` directly rather than `handleChangeView`, because that callback changes identity
   * with `activeView` and this effect must not re-run — it would re-fetch on every view switch. None
   * of what it adds is wanted here anyway: there is no scroll position to save at mount, and no
   * project list to refresh on the way out of a dashboard nobody has looked at.
   */
  // The "loading" state cannot be the initial one: this page is prerendered as static HTML, so the
  // first client render has to match markup produced without a URL to read. Announcing the fetch is
  // therefore the second render either way.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("doc");
    if (!id) return;

    let active = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- hydration-safe read of the address bar
    setSharedDocState("loading");
    setActiveView("inspector");

    getSavedFile(id)
      .then((saved) => {
        if (!active) return;
        // A slow fetch must not reach past a doc the reader opened themselves while it was in
        // flight. Their choice is the more recent one, so it stands and this result is dropped.
        if (docIdRef.current) {
          setSharedDocState("none");
          return;
        }
        if (!saved) {
          // The link outlived the file. Drop the id from the address bar so a reload stops retrying
          // a doc that is not coming back.
          setSharedDocState("missing");
          clearDocParam();
          return;
        }
        handleLoad(saved.data, saved.filename, saved.id);
      })
      .catch(() => {
        if (!active) return;
        // Unlike a missing doc, this may well succeed on a retry, so the id stays in the URL.
        setSharedDocState("none");
        showError(
          "Could not open that link",
          "The file this link points to could not be loaded. Check your connection, then reload the page to try again."
        );
      });

    return () => {
      active = false;
    };
  }, [handleLoad, showError]);

  /**
   * Close the open doc, back to the state before anything was loaded.
   *
   * This takes the same route as opening a different doc: `setDocId` is what the subscription
   * effect keys on, so setting it to null runs that effect's cleanup and detaches the listener,
   * exactly as a switch does. There is no separate teardown to keep in step.
   *
   * Local only. Nothing under `/sessions/<docId>` is written or deleted, so anyone else with this
   * doc open keeps their session and their overlays untouched.
   */
  const handleCloseDoc = useCallback(() => {
    setData(null);
    setFilename(null);
    clearOverlays();
    setDocId(null);
    clearDocParam();
  }, [clearOverlays]);

  /**
   * A doc was removed from the shared bank. Only the doc on screen closes; removing any other doc
   * from the loader list just drops it from that list and leaves the current work alone.
   */
  const handleDocRemoved = useCallback(
    (removedDocId: string) => {
      if (removedDocId !== docId) return;
      handleCloseDoc();
    },
    [docId, handleCloseDoc]
  );

  /**
   * Address a write to the open doc's room.
   *
   * An open doc is always a session, so the guard below is now a guard against a *window* rather than
   * against a whole entry point. The postMessage import path used to mount with `initialState` and no
   * doc id at all, which made every write through here a silent no-op for the life of that tab; it now
   * gets a real id from the project setup submit. What is left is the gap before that submit — the
   * handoff's document is on screen behind the modal, and the modal is what produces the id.
   *
   * Every change callback funnels through here, which makes it the single place to notice a
   * rejected write. All but one have already updated local state by the time the rejection arrives, so the
   * change stays on screen and the toast is the only signal that it may not have persisted.
   *
   * The exception is `handleChangeProjectOwners`, which patches nothing locally: owners live in a map
   * this view subscribes to, and RTDB raises the local snapshot for a local write before the server
   * confirms it, so the echo updates the screen within a tick. Patching as well would just be a second
   * source for the same value. That is the same rule the dashboard's `handleChangeOwners` follows.
   */
  const writeToSession = useCallback(
    (write: (sessionId: string) => Promise<unknown>) => {
      if (!docId) return;
      write(docId).catch(() =>
        showError(
          "Change may not have saved",
          "Your change is still shown here, but it may not have reached the server. Check your connection, then make the change again to be sure it sticks."
        )
      );
    },
    [docId, showError]
  );

  const handleSaveRating = useCallback((id: string, rating: number) => {
    setRatings((prev) => ({ ...prev, [id]: rating }));
    writeToSession((sid) => updateRating(sid, id, rating));
  }, [writeToSession]);

  /**
   * Replace the open project's owners, from the header's team panel.
   *
   * No optimistic local patch, deliberately — see `writeToSession` above. `previous` is the tombstone
   * list and is not optional: `setProjectAssignees` removes an owner only by writing their key as an
   * explicit `null`, so without it removals would appear to work and then quietly not happen.
   */
  const handleChangeProjectOwners = useCallback((memberIds: string[]) => {
    const previous = ownerIdsFrom(projectAssignees);
    writeToSession((sid) => writeProjectAssignees(sid, memberIds, previous));
  }, [projectAssignees, writeToSession]);

  const handleClearRating = useCallback((id: string) => {
    setRatings((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    writeToSession((sid) => clearRating(sid, id));
  }, [writeToSession]);

  /**
   * Set or clear one question's approval.
   *
   * Approving is a collaborative act, so it goes to the room like an edit does — everyone in the
   * session sees the box turn green. Who *may* approve is decided in `SectionGroup`, from the section's
   * reviewer; withdrawing is deliberately open to anyone, so a stale approval never waits on one person.
   */
  const setApprovedState = useCallback(
    (id: string, approved: boolean) => {
      const next = { ...itemStatusRef.current };
      if (approved) next[id] = "approved";
      else delete next[id];
      itemStatusRef.current = next;
      setItemStatus(next);
      writeToSession((sid) =>
        approved ? updateItemStatus(sid, id, "approved") : clearItemStatus(sid, id)
      );
    },
    [writeToSession]
  );

  const handleApprove = useCallback((id: string) => setApprovedState(id, true), [setApprovedState]);
  const handleUnapprove = useCallback(
    (id: string) => setApprovedState(id, false),
    [setApprovedState]
  );

  /**
   * Withdraw an approval because the answer text changed under it.
   *
   * An approval means a human read *that text* and signed off on it, so any change to the effective
   * answer — saving an edit, or reverting one — sends the question back to Ready for a fresh look.
   * Silent about it when the question was not approved, which is the common case.
   *
   * The card also *refuses* to edit an approved answer, which is the primary guard and the one a reader
   * sees. This stays as the backstop: it is what keeps the invariant if an edit reaches the state by any
   * other route, and it costs nothing on the overwhelmingly common unapproved path.
   */
  const revokeApprovalForEdit = useCallback(
    (id: string) => {
      if (!itemStatusRef.current[id]) return;
      setApprovedState(id, false);
    },
    [setApprovedState]
  );

  const handleSaveEdit = useCallback((id: string, answer: string) => {
    setEditedAnswers((prev) => ({ ...prev, [id]: answer }));
    writeToSession((sid) => updateAnswer(sid, id, answer));
    revokeApprovalForEdit(id);
  }, [writeToSession, revokeApprovalForEdit]);

  const handleClearEdit = useCallback((id: string) => {
    setEditedAnswers((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    revokeApprovalForEdit(id);
    writeToSession((sid) => clearAnswer(sid, id));
  }, [writeToSession, revokeApprovalForEdit]);

  // Comments. The author is `myPresence`, the signed-in user's team-bank entry; with no entry yet there is
  // nobody to attribute a comment to, and the card disables its form until there is.
  //
  // Posting does not go through `writeToSession`: its toast says the change "is still shown here", which
  // is the one thing a failed comment is not — RTDB withdraws the rejected write from the thread. Instead
  // the promise rejects, and `CommentThread` puts the text back in the box it was cleared from.
  const handleAddComment = useCallback(
    (id: string, text: string): Promise<void> => {
      const posted =
        docId && myPresence
          ? addComment(docId, id, myPresence, text)
          : Promise.reject(new Error("No session to post the comment to"));
      return posted.catch((err) => {
        showError(
          "Comment not posted",
          "It did not reach the server, so it has been put back in the comment box. Check your connection, then post it again."
        );
        throw err;
      });
    },
    [docId, myPresence, showError]
  );

  // Who may reopen the LLM judge's comment (the section reviewer only) is decided in `SectionGroup`;
  // the approval it withdraws on an approved question is withdrawn by `QuestionCard`, after asking.
  const handleSetCommentResolved = useCallback(
    (id: string, commentId: string, resolved: boolean) => {
      if (resolved && !myPresence) return;
      writeToSession((sid) => setCommentResolved(sid, id, commentId, resolved ? myPresence! : null));
    },
    [writeToSession, myPresence]
  );

  const handleDeleteComment = useCallback(
    (id: string, commentId: string) => {
      writeToSession((sid) => deleteComment(sid, id, commentId));
    },
    [writeToSession]
  );

  // All four take a SectionInfo.key. Assignment is a property of a section, so there is no
  // per-question path into these any more.
  const handleSaveSectionAssignee = useCallback((sectionKey: string, memberId: string) => {
    setSectionAssignees((prev) => ({ ...prev, [sectionKey]: memberId }));
    writeToSession((sid) => updateSectionAssignee(sid, sectionKey, memberId));
  }, [writeToSession]);

  const handleClearSectionAssignee = useCallback((sectionKey: string) => {
    setSectionAssignees((prev) => {
      const next = { ...prev };
      delete next[sectionKey];
      return next;
    });
    writeToSession((sid) => clearSectionAssignee(sid, sectionKey));
  }, [writeToSession]);

  const handleSaveSectionReviewer = useCallback((sectionKey: string, memberId: string) => {
    setSectionReviewers((prev) => ({ ...prev, [sectionKey]: memberId }));
    writeToSession((sid) => updateSectionReviewer(sid, sectionKey, memberId));
  }, [writeToSession]);

  const handleClearSectionReviewer = useCallback((sectionKey: string) => {
    setSectionReviewers((prev) => {
      const next = { ...prev };
      delete next[sectionKey];
      return next;
    });
    writeToSession((sid) => clearSectionReviewer(sid, sectionKey));
  }, [writeToSession]);

  /**
   * A document was exported and archived.
   *
   * Both the export stamp and the archive entry live outside anything the dashboard subscribes to, so
   * without this its completed list would keep the project in the active grid until the next time the
   * tab was entered from elsewhere.
   */
  const handleExported = useCallback(() => {
    setOverviewRefreshKey((key) => key + 1);
  }, []);

  /**
   * Open a project from the dashboard.
   *
   * The dashboard deliberately holds no documents, so the content has to be fetched before anything
   * can be shown — the same route the `?doc=` link takes. `handleLoad` then does the rest: it clears
   * the previous document's overlays, repoints the session subscription at the new room, seeds that
   * room if nobody has opened this project before, and syncs the address bar.
   */
  const handleOpenProject = useCallback(
    (projectId: string) => {
      setOpeningProjectId(projectId);
      getSavedFile(projectId)
        .then((saved) => {
          if (!saved) {
            showError(
              "That project is no longer available",
              "It has been removed from the shared list since this dashboard was loaded. Switch away and back to refresh the list."
            );
            return;
          }
          handleLoad(saved.data, saved.filename, saved.id);
          handleChangeView("inspector");
        })
        .catch(() =>
          showError(
            "Could not open that project",
            "Its results could not be loaded. Check your connection, then try again."
          )
        )
        .finally(() => setOpeningProjectId(null));
    },
    [handleLoad, handleChangeView, showError]
  );

  /** Open the file picker. The modal follows once a file has been picked and parsed. */
  const handleNewProject = useCallback(() => {
    setCreateError(null);
    newProjectInputRef.current?.click();
  }, []);

  /**
   * A file has been picked: read and parse it before anything else.
   *
   * Parsing here rather than on submit is what keeps the modal honest — nobody is asked to schedule and
   * staff a file that was never going to load. The failure goes to the app-wide toast, which sits
   * outside the view switch and so is visible from either tab.
   */
  const handleNewProjectFileChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      // Reset first, so picking the same file again re-fires `change` — including after a failure,
      // which is exactly when somebody retries the same path.
      e.target.value = "";
      if (!file) return;

      readJsonFile(file)
        .then((data) => {
          setCreateError(null);
          setPendingProject({ filename: file.name, data });
        })
        .catch((err: unknown) =>
          showError(
            "That file could not be used",
            err instanceof Error ? err.message : "Failed to parse file."
          )
        );
    },
    [showError]
  );

  /**
   * Submit the setup modal: create the project if it does not exist yet, configure it if it does, then
   * open it either way.
   *
   * The two halves differ only in who writes the record. From a picked file, `createProject` writes it
   * here, name and due date and all, in one atomic create — so a name the reader changed in the modal
   * costs nothing extra, it is simply the name the record is minted with. From the snap handoff the
   * record was already written — `ImportHandoff` saves on accept so it can ACK the sender without
   * waiting on a human — so there is nothing to create, the due date goes through `setDueDate`, and a
   * changed name has to be an edit to a record that already exists.
   *
   * What both halves share is the part that matters: the owners are never written separately. They are
   * handed to `handleLoad`, which puts them in the session seed, because `ensureSession` aborts against a
   * room that already exists. That is also why the handoff does not open its document until this point.
   */
  const handleSubmitProject = useCallback(
    ({ filename: name, dueDate, ownerIds }: NewProjectValues) => {
      if (!pendingProject) return;
      const { data, existingDocId } = pendingProject;

      setCreatingProject(true);
      setCreateError(null);

      const open = (docId: string) => {
        handleLoad(data, name, docId, ownerIds);
        handleChangeView("inspector");
        setPendingProject(null);
      };

      if (existingDocId) {
        // The due date is the only thing left to write on the record itself. Not awaited before opening:
        // the project is already saved and the room is what the reader is waiting for, so a slow or
        // failed date write should not hold the document shut.
        setDueDate(existingDocId, dueDate).catch(() =>
          showError(
            "The due date may not have saved",
            "The project is open and everything else was kept, but its due date may not have reached the server. Set it again from the Overview dashboard to be sure."
          )
        );

        // The rename is the exception, and it *is* awaited. Unlike the date it can be refused — another
        // project may already own the name — and the answer to that is the same as on the create path:
        // keep the modal open with the reason, so the name can be changed. Opening first and reporting
        // afterwards would leave the project on screen under a name it was not saved with.
        //
        // Skipped entirely when the name is untouched, so the ordinary handoff still opens without
        // waiting on a read of the bank.
        if (name === pendingProject.filename) {
          open(existingDocId);
          setCreatingProject(false);
          return;
        }

        renameSavedFile(existingDocId, name)
          .then((result) => {
            if (!result.ok) {
              setCreateError(
                `A different project is already called "${name}". Choose another name, or remove that project first.`
              );
              return;
            }
            open(existingDocId);
          })
          .catch(() =>
            setCreateError("The project could not be renamed, so it was left as it was. Try again.")
          )
          .finally(() => setCreatingProject(false));
        return;
      }

      // A rejection leaves the modal open with the reason, because in every rejecting case there is
      // nothing to open: `duplicate` means this document is already a project, and `filenameConflict`
      // means a *different* document owns the name, whose room holds somebody else's work.
      createProject({ filename: name, data, dueDate })
        .then((result) => {
          if (!result.ok) {
            setCreateError(
              result.reason === "duplicate"
                ? `This file is already saved as a project. Open it from the project list instead, or pick a different file.`
                : `A different project is already called "${name}". Choose another name, or remove that project first.`
            );
            return;
          }
          open(result.id);
        })
        .catch(() =>
          setCreateError("The project could not be saved for the team, so it was not created.")
        )
        .finally(() => setCreatingProject(false));
    },
    [pendingProject, handleLoad, handleChangeView, showError]
  );

  /**
   * Close the setup modal without going ahead.
   *
   * For a picked file that is all it is — nothing was written. For the handoff it is a discard: the
   * record is already in the bank, so backing out has to take it back out again, or an abandoned batch
   * would sit on the dashboard as a project with no due date and no owners. The button says "Discard
   * batch" on that path rather than "Cancel", because this is destructive and the snap has already been
   * told the batch was saved.
   */
  const handleCancelProject = useCallback(() => {
    const existingDocId = pendingProject?.existingDocId;
    setPendingProject(null);
    setCreateError(null);
    if (!existingDocId) return;

    // The handoff seeds the batch's document from `initialState` with no `docId` behind it, so it is on
    // screen and editable while the modal is open. Left there, every edit after the discard would be
    // dropped silently by `writeToSession` — there is no room to address it to.
    handleCloseDoc();
    // The dashboard's Remove is admin-only, so only an admin can be pointed at it. Anyone else is told
    // to ask one — Discard itself is open to the uploader, but there is no second place for them to retry.
    removeSavedFile(existingDocId).catch(() =>
      showError(
        "The batch may not have been discarded",
        isAdmin
          ? "It could not be removed from the shared list. Check your connection, then remove it from the Overview dashboard."
          : "It could not be removed from the shared list. Check your connection, then ask an admin to remove it from the Overview dashboard."
      )
    );
  }, [pendingProject, showError, handleCloseDoc, isAdmin]);

  /** The three tallies the top bar reports, counted once over the whole file. */
  const stateCounts = useMemo(() => {
    const counts = { unanswered: 0, ready: 0, approved: 0 };
    for (const item of data?.items ?? []) {
      counts[
        questionState(item.answer, editedAnswers[item.id], itemStatus[item.id] === "approved")
      ]++;
    }
    return counts;
  }, [data, editedAnswers, itemStatus]);

  /**
   * Sections are resolved once per file, from the *full* item list.
   *
   * Deliberately memoised on `data` alone. Resolving over filteredItems would let topic
   * inference redraw its boundaries on every keystroke in the search box, rearranging sections
   * under the user and appearing to move assignments between them.
   */
  const sectionMap = useMemo(
    () => resolveSections(data?.items ?? []),
    [data]
  );

  const sectionKeys = useMemo(
    () => new Set(sectionMap.sections.map((s) => s.key)),
    [sectionMap]
  );

  // Per-person filter options, computed dynamically from who actually owns or reviews a section of
  // the currently loaded file (not the full team bank). Read off the section maps because sections
  // are the only unit work is handed out in — this used to scan every item's own assignee.
  const personFilterOptions = useMemo((): PersonFilterOption[] => {
    if (!data) return [];

    // Walks sections rather than items: a role map is keyed by section now, so an entry for a
    // section the current file does not contain must not raise a filter option.
    function distinctMemberIds(roleMap: Record<string, string>): Set<string> {
      const ids = new Set<string>();
      for (const section of sectionMap.sections) {
        const id = roleMap[section.key];
        if (id) ids.add(id);
      }
      return ids;
    }

    // Just the name: the dropdown's "Filter by assignee" / "Filter by reviewer" group says which role.
    function toOptions(ids: Set<string>, prefix: string): PersonFilterOption[] {
      return Array.from(ids)
        .map((id) => teamMembers.find((m) => m.id === id))
        .filter((m): m is TeamMember => m !== undefined)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((m) => ({ value: `${prefix}:${m.id}`, label: m.name }));
    }

    return [
      ...toOptions(distinctMemberIds(sectionAssignees), "assignee"),
      ...toOptions(distinctMemberIds(sectionReviewers), "reviewer"),
    ];
  }, [data, sectionAssignees, sectionReviewers, teamMembers, sectionMap]);

  /**
   * The filters actually in force.
   *
   * A person filter whose option has gone — their last assignment was cleared, or they were removed
   * from the team bank — falls back to "All sections" rather than silently showing nothing. Derived
   * rather than written back into `filters`: correcting it through an effect meant a render where the
   * list really was empty, and the dropdown had to be told twice what it was already showing.
   */
  /**
   * The LLM attention priority options, with how many questions currently stand at each — offered only
   * for a judged file. Counted with `openJudgePriority`, the same test the card badges and the filter
   * use, so a resolved judge comment leaves the count as it leaves the list.
   */
  const priorityFilterOptions = useMemo((): PriorityFilterOption[] => {
    if (!data || data.judgeModel === undefined) return [];
    const counts: Record<JudgePriority, number> = { high: 0, medium: 0, low: 0 };
    for (const item of data.items) {
      const p = openJudgePriority(item, comments[item.id]);
      if (p) counts[p] += 1;
    }
    return JUDGE_PRIORITIES.map((level) => ({
      value: `priority:${level}`,
      label: `${JUDGE_PRIORITY_LABEL[level]} priority (${counts[level]})`,
    }));
  }, [data, comments]);

  const effectiveFilters = useMemo((): Filters => {
    const { section } = filters;
    // A priority filter on a file with no judge data has nothing to select; show it as all sections.
    if (parsePriorityFilter(section, sectionKeys) !== null) {
      return priorityFilterOptions.length > 0 ? filters : { ...filters, section: "" };
    }
    if (parsePersonFilter(section, sectionKeys) === null) return filters;
    if (personFilterOptions.some((opt) => opt.value === section)) return filters;
    return { ...filters, section: "" };
  }, [filters, personFilterOptions, priorityFilterOptions, sectionKeys]);

  const filteredItems = useMemo((): QAItem[] => {
    if (!data) return [];
    const { status, section, search } = effectiveFilters;
    const term = search.toLowerCase();

    // The person filter selects whole sections, so the matching set is read straight off the
    // section-keyed maps rather than reconstructed from which items a member happened to hold.
    let matchingSections: Set<string> | null = null;
    const priority = parsePriorityFilter(section, sectionKeys);
    const person = parsePersonFilter(section, sectionKeys);
    if (person) {
      const roleMap =
        person.roleKind === "assignee" ? sectionAssignees : sectionReviewers;
      matchingSections = new Set(
        sectionMap.sections
          .filter((sec) => roleMap[sec.key] === person.memberId)
          .map((sec) => sec.key)
      );
    }

    return data.items.filter((item) => {
      const effectiveAnswer = editedAnswers[item.id] ?? item.answer;
      // "Approved" is a human sign-off now, not "the model answered it", so this filter no longer
      // matches a question just because it has answer text. Ready questions are reachable through
      // "All".
      const state = questionState(
        item.answer,
        editedAnswers[item.id],
        itemStatus[item.id] === "approved"
      );
      if (status === "approved" && state !== "approved") return false;
      if (status === "unanswered" && state !== "unanswered") return false;
      if (priority) {
        if (openJudgePriority(item, comments[item.id]) !== priority) return false;
      } else if (matchingSections) {
        if (!matchingSections.has(sectionKeyOf(sectionMap, item))) return false;
      } else if (section && sectionKeyOf(sectionMap, item) !== section) {
        return false;
      }
      if (term) {
        const inQ = item.question.toLowerCase().includes(term);
        const inA = effectiveAnswer.toLowerCase().includes(term);
        if (!inQ && !inA) return false;
      }
      return true;
    });
  }, [
    data,
    effectiveFilters,
    editedAnswers,
    itemStatus,
    sectionAssignees,
    sectionReviewers,
    sectionMap,
    sectionKeys,
    comments,
  ]);

  /**
   * Cards that stopped matching the filter stay on screen until the reader moves on.
   *
   * The match is recomputed on every change — approving, resolving the judge's comment, a collaborator
   * reassigning a section — and dropping a card the moment it stops matching pulled it out from under
   * whoever was reading it. So every question that has matched under the current filter is kept, and
   * one that no longer matches is drawn with a "No longer matches filter" badge instead of vanishing.
   * A card that matches again simply loses the badge.
   *
   * The kept set belongs to one filter on one doc (`filterKey`): changing or clearing the filter, opening
   * another doc, or clicking Refresh (which bumps `filterRefresh`) starts it again from what matches now.
   * It is adjusted during render rather than in an effect, like `QuestionCard`'s reset on approval, so
   * there is never a render in which a card has already gone.
   */
  const [filterRefresh, setFilterRefresh] = useState(0);
  const filterKey = JSON.stringify([
    docId,
    effectiveFilters.status,
    effectiveFilters.section,
    effectiveFilters.search,
    filterRefresh,
  ]);
  const [keptMatches, setKeptMatches] = useState<{ key: string; ids: ReadonlySet<string> }>({
    key: "",
    ids: new Set(),
  });
  let keptIds = keptMatches.ids;
  if (keptMatches.key !== filterKey) {
    keptIds = new Set(filteredItems.map((item) => item.id));
    setKeptMatches({ key: filterKey, ids: keptIds });
  } else if (filteredItems.some((item) => !keptIds.has(item.id))) {
    keptIds = new Set([...keptIds, ...filteredItems.map((item) => item.id)]);
    setKeptMatches({ key: filterKey, ids: keptIds });
  }

  const matchingIds = new Set(filteredItems.map((item) => item.id));
  // Document order, the matching and the kept together, so a stale card stays exactly where it was.
  const displayedItems = data
    ? data.items.filter((item) => matchingIds.has(item.id) || keptIds.has(item.id))
    : [];
  const staleIds = new Set(
    displayedItems.filter((item) => !matchingIds.has(item.id)).map((item) => item.id)
  );

  const grouped = groupBySection(displayedItems, sectionMap);

  return (
    <div className="app-shell">
      <Sidebar
        activeView={activeView}
        onChangeView={handleChangeView}
        userEmail={userEmail}
        darkMode={darkMode}
        onToggleDark={toggleDark}
        onSignOut={onSignOut}
        showAdmin={isAdmin}
      />

      <div className="app-content">
        {/* The header is the open document's toolbar — file loader, filename, share, export, counts —
            so it has nothing to say on the dashboard, which is about the projects you have not opened,
            or on the Admin tab, which is about the tool rather than any one document. It renders
            outside the view toggle, so it is gated here rather than hidden by a class. */}
        {activeView !== "overview" && activeView !== "admin" && (
          <Header
            data={data}
            filename={filename}
            readyCount={stateCounts.ready}
            approvedCount={stateCounts.approved}
            unansweredCount={stateCounts.unanswered}
            totalCount={data?.items.length ?? 0}
            onLoad={handleLoad}
            teamMembers={teamMembers}
            assignableMembers={assignableMembers}
            onChangeProjectOwners={handleChangeProjectOwners}
            docId={docId}
            editedAnswers={editedAnswers}
            ratings={ratings}
            contextUrls={contextUrls}
            onError={showError}
            onDocRemoved={handleDocRemoved}
            onExported={handleExported}
            onNewProject={handleNewProject}
            isAdmin={isAdmin}
          />
        )}

        {hasVisitedOverview && (
          <div className={activeView === "overview" ? "" : "u-hide"}>
            <OverviewView
              teamMembers={teamMembers}
              userEmail={userEmail}
              onOpenProject={handleOpenProject}
              onNewProject={handleNewProject}
              openingProjectId={openingProjectId}
              onError={showError}
              refreshKey={overviewRefreshKey}
              isAdmin={isAdmin}
            />
          </div>
        )}

        <div className={activeView === "inspector" ? "" : "u-hide"}>
          {/* No "Live session" banner. It showed whenever any document was open and said nothing
              about the connection itself, so it was decoration — every project is live. Who else is
              working, and where, is shown on the question cards by presence instead. */}

          {data ? (
            <>
              {/* The effective filters, so a person filter that fell away shows as "All sections"
                  rather than as an option the dropdown no longer has. */}
              <FilterBar
                filters={effectiveFilters}
                sections={sectionMap.sections}
                personFilterOptions={personFilterOptions}
                priorityFilterOptions={priorityFilterOptions}
                onChange={setFilters}
                resultCount={filteredItems.length}
                totalCount={data.items.length}
                staleCount={staleIds.size}
                onRefresh={() => setFilterRefresh((n) => n + 1)}
              />

              {/* Wide, like the dashboard: a section header needs ~74rem to hold every slot on one line. */}
              <main className="app-main app-main--wide">
                {grouped.length === 0 ? (
                  <div className="empty-state">
                    <i className="p-icon--search p-icon--xx-large u-text--muted"></i>
                    {/* No Clear button of its own: the filter bar directly above already shows
                        "Clear filters" whenever a filter is set, which is the only way to get here. */}
                    <p className="p-heading--4">No questions match your filters</p>
                  </div>
                ) : (
                  <div className="section-groups">
                    {grouped.map(({ section, items }, sectionIndex) => (
                      <SectionGroup
                        key={section.key}
                        section={section}
                        // Position in the rendered list, used only to mint a DOM id for the
                        // section's panel. Section keys cannot do that job: they carry spaces and
                        // punctuation, and squeezing those out collides ("A/B" and "A B" both
                        // become "A-B"), which would point one header's aria-controls at another
                        // section's questions.
                        index={sectionIndex}
                        items={items}
                        searchTerm={effectiveFilters.search}
                        editedAnswers={editedAnswers}
                        onSaveEdit={handleSaveEdit}
                        onClearEdit={handleClearEdit}
                        ratings={ratings}
                        onSaveRating={handleSaveRating}
                        onClearRating={handleClearRating}
                        contextUrls={contextUrls}
                        itemStatus={itemStatus}
                        onApprove={handleApprove}
                        onUnapprove={handleUnapprove}
                        expandedIds={viewState.expandedQuestions}
                        onSetExpanded={handleSetExpanded}
                        open={viewState.collapsedSections[section.key] !== true}
                        onSetOpen={handleSetSectionOpen}
                        sectionAssignee={sectionAssignees[section.key]}
                        onSaveSectionAssignee={handleSaveSectionAssignee}
                        onClearSectionAssignee={handleClearSectionAssignee}
                        sectionReviewer={sectionReviewers[section.key]}
                        onSaveSectionReviewer={handleSaveSectionReviewer}
                        onClearSectionReviewer={handleClearSectionReviewer}
                        myMemberId={me?.id}
                        teamMembers={teamMembers}
                        assignableMembers={assignableMembers}
                        questionEditors={questionEditors}
                        myPresence={myPresence}
                        comments={comments}
                        staleIds={staleIds}
                        onAddComment={handleAddComment}
                        onSetCommentResolved={handleSetCommentResolved}
                        onDeleteComment={handleDeleteComment}
                        onClaimEditing={handleClaimEditing}
                        onPublishEditing={handlePublishEditing}
                      />
                    ))}
                  </div>
                )}

              </main>
            </>
          ) : sharedDocState === "loading" ? (
            <main className="app-main no-file-state">
              <i className="p-icon--spinner u-animation--spin p-icon--xx-large"></i>
              <h2 className="p-heading--2">Opening shared file</h2>
              <p className="u-text--muted">Fetching the file this link points to.</p>
            </main>
          ) : (
            <main className="app-main no-file-state">
              {/* A dead share link is worth naming. Left unsaid, it looks exactly like never having
                  opened anything, and the reader is left to wonder whether the link or the app is
                  at fault. */}
              {sharedDocState === "missing" && (
                <div
                  className="p-notification--caution no-file-state__notice"
                  role="status"
                >
                  <div className="p-notification__content">
                    <h5 className="p-notification__title">File no longer available</h5>
                    <p className="p-notification__message">
                      The file this link points to has been removed from the shared list. Load
                      another file below, or ask whoever shared the link for an up-to-date one.
                    </p>
                  </div>
                </div>
              )}
              <i className="p-icon--file p-icon--xx-large"></i>
              <h2 className="p-heading--2">No file loaded</h2>
              <p className="u-text--muted">
                Use <strong>Projects</strong> above to open a saved project, or start a new one from
                there or from the Overview dashboard.
              </p>
              <div className="p-card no-file-state__example">
                <p><strong>Expected JSON format:</strong></p>
                <pre className="u-no-margin--bottom">{`{
  "generated_at": "2026-04-09T...",
  "model": "model-name",
  "results": [
    {
      "id": "1.1",
      "question": "...",
      "answer": "..."
    }
  ]
}`}</pre>
              </div>
            </main>
          )}
        </div>

        {hasVisitedDatabase && (
          // Tested for equality rather than inequality: with a third view, "not the inspector" was
          // also true on the dashboard, which would have shown the database underneath it.
          <div className={activeView === "database" ? "" : "u-hide"}>
            <RfpDatabaseView />
          </div>
        )}

        {/* Admins only — the sidebar does not offer the tab to anyone else. Gated here as well, because
            admin power arrives live and can be revoked while the tab is open: the page is replaced
            rather than left on screen with controls the rules will now refuse. */}
        {hasVisitedAdmin && (
          <div className={activeView === "admin" ? "" : "u-hide"}>
            {isAdmin ? (
              <AdminView
                teamMembers={teamMembers}
                admins={admins ?? {}}
                me={me}
                onError={showError}
                onDocRemoved={handleDocRemoved}
                onExported={handleExported}
              />
            ) : (
              <main className="app-main">
                <div className="empty-state">
                  <i className="p-icon--lock-locked p-icon--xx-large"></i>
                  <p className="p-heading--4">You no longer have admin access</p>
                  <p className="u-text--muted">An admin can grant it again.</p>
                </div>
              </main>
            )}
          </div>
        )}
      </div>

      {/* The one file input for creating a project, driven by both the dashboard's New project button
          and the header's Projects dropdown. Outside the view switch so neither view's mounting state
          can take it away mid-pick. */}
      <input
        ref={newProjectInputRef}
        type="file"
        accept=".json,application/json"
        onChange={handleNewProjectFileChange}
        className="u-hide"
      />

      {/* Mounted only while a project is staged, so each open starts from a clean due date and team. */}
      {pendingProject && (
        <NewProjectModal
          filename={pendingProject.filename}
          data={pendingProject.data}
          teamMembers={teamMembers}
          myMemberId={me?.id ?? null}
          error={createError}
          submitting={creatingProject}
          onSubmit={handleSubmitProject}
          onCancel={handleCancelProject}
          // Backing out of a handed-off batch deletes the record that was already saved for it, so the
          // button says what it does.
          cancelLabel={pendingProject.existingDocId ? "Discard batch" : undefined}
        />
      )}

      {/* Failure notice. Stays until dismissed, because something that did not persist is worth
          noticing rather than something to let fade away. */}
      {errorNotice && (
        <div className="write-toast">
          <div className="p-notification--negative u-no-margin--bottom" role="alert">
            <div className="p-notification__content">
              <h5 className="p-notification__title">{errorNotice.title}</h5>
              <p className="p-notification__message">{errorNotice.message}</p>
            </div>
            <button
              className="p-notification__close"
              onClick={() => setErrorNotice(null)}
            >
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
