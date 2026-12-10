"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ProjectCard from "./ProjectCard";
import ProjectListRow from "./ProjectListRow";
import ProjectSummaryStrip from "./ProjectSummaryStrip";
import CompletedProjectsList from "./CompletedProjectsList";
import MyAssignments from "./MyAssignments";
import TeamMemberMultiSelect from "./TeamMemberMultiSelect";
import ModeToggle from "./ModeToggle";
import Dropdown, { type DropdownOption } from "./Dropdown";
import ManageUsersPanel from "./ManageUsersPanel";
import type { ModeToggleOption } from "./ModeToggle";
import { listProjectMetas, setDueDate } from "@/lib/savedFiles";
import { listArchivedProjects, setDealStatus } from "@/lib/archive";
import { setProjectAssignees } from "@/lib/session";
import {
  EMPTY_OVERLAYS,
  STATUS_BANDS,
  computeProjectStats,
  isOverdue,
  ownerIdsOf,
  sameOverlays,
  subscribeToProjectOverlays,
} from "@/lib/projects";
import { findMemberByEmail } from "@/lib/teamBank";
import type {
  ArchivedProjectMeta,
  ProjectMeta,
  ProjectOverlays,
  ProjectSummary,
  TeamMember,
  DealStatus,
} from "@/lib/types";

type SortKey = "dueDate" | "progress" | "filename" | "uploadedAt";
type StatusFilter = "all" | "in-progress" | "complete" | "overdue";

const SORT_OPTIONS: readonly DropdownOption<SortKey>[] = [
  { value: "dueDate", label: "Due date" },
  { value: "progress", label: "Least complete first" },
  { value: "filename", label: "Name" },
  { value: "uploadedAt", label: "Recently uploaded" },
];

const STATUS_FILTER_OPTIONS: readonly DropdownOption<StatusFilter>[] = [
  { value: "all", label: "All" },
  { value: "in-progress", label: "In progress" },
  { value: "complete", label: "Fully approved" },
  { value: "overdue", label: "Overdue" },
];
type Tab = "projects" | "mine";
/** Cards show a project's full detail; the list trades that for rows that compare down a column. */
type ViewMode = "cards" | "list";

const VIEW_MODE_KEY = "overviewViewMode";

/** Module-level so the array identity is stable across renders. */
const VIEW_MODE_OPTIONS: readonly ModeToggleOption<ViewMode>[] = [
  { value: "cards", label: "Cards", icon: "p-icon--switcher-dashboard" },
  { value: "list", label: "List", icon: "p-icon--menu" },
];

/**
 * The two halves of the dashboard, as the same underline-tab control the Cards/List switch uses.
 *
 * They were a pair of filled `p-button--brand` / `--base` buttons, which read as two actions sitting
 * next to two more (New project, Manage Users) rather than as one two-state switch. Same component
 * means the same `aria-pressed` pair and the same bar, so the two switches on this screen cannot drift.
 */
//
// Labels alone, deliberately — like the question card's AI/Edited tabs and unlike Cards/List. An icon is
// a flex item beside the label, so `justify-content: center` centres the *pair* and leaves the label
// itself sitting right of its own underline's midpoint. With a bar this short that is plainly visible.
const TAB_OPTIONS: readonly ModeToggleOption<Tab>[] = [
  { value: "projects", label: "All projects" },
  { value: "mine", label: "My assignments" },
];

interface Props {
  teamMembers: TeamMember[];
  userEmail?: string;
  /** Open a project in the collaborative inspector. Resolves once its document has loaded. */
  onOpenProject: (projectId: string) => void;
  /**
   * Start creating a project: opens the file picker, then the configuration modal.
   *
   * Owned by `AppShell` rather than here because the Projects dropdown in the Collab UI's header
   * starts the same flow, and the shell is the only parent both views have.
   */
  onNewProject: () => void;
  /** The project currently being fetched, so its card can show progress. */
  openingProjectId: string | null;
  onError: (title: string, message: string) => void;
  /**
   * Bumped by the shell each time the dashboard is shown. The project list is read one-shot rather
   * than watched (see `listProjectMetas`), so this is what brings in projects added, removed or
   * exported elsewhere without a page reload.
   */
  refreshKey: number;
  /** Whether the signed-in user holds admin power. Gates Manage Users' Remove. */
  isAdmin: boolean;
}

export default function OverviewView({
  teamMembers,
  userEmail,
  onOpenProject,
  onNewProject,
  openingProjectId,
  onError,
  refreshKey,
  isAdmin,
}: Props) {
  const [metas, setMetas] = useState<ProjectMeta[] | null>(null);
  const [overlaysById, setOverlaysById] = useState<Record<string, ProjectOverlays>>({});
  const [archived, setArchived] = useState<ArchivedProjectMeta[]>([]);
  const [archiveLoading, setArchiveLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [tab, setTab] = useState<Tab>("projects");
  // List is the default for anyone who has never picked; a stored choice of either wins after mount.
  const [viewMode, setViewMode] = useState<ViewMode>("list");
  // Target of an exported card's export icon, which jumps down to the completed list.
  const completedRef = useRef<HTMLDivElement>(null);
  const showCompleted = useCallback(() => {
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    completedRef.current?.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  }, []);
  const [sortKey, setSortKey] = useState<SortKey>("dueDate");
  const [ownerFilter, setOwnerFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  // Owners staged in the bulk bar, applied to the whole selection on Assign rather than on each pick.
  const [stagedOwnerIds, setStagedOwnerIds] = useState<string[]>([]);

  // ── View mode ──
  //
  // Read after mount rather than in the initial state, because `output: 'export'` prerenders this and
  // an initial value taken from `localStorage` would not match the prerendered HTML. Same reason
  // `AppShell` loads the dark-mode preference in an effect.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- hydration-safe read of a stored preference
    if (localStorage.getItem(VIEW_MODE_KEY) === "cards") setViewMode("cards");
  }, []);

  const changeViewMode = useCallback((next: ViewMode) => {
    setViewMode(next);
    localStorage.setItem(VIEW_MODE_KEY, next);
  }, []);

  // ── Project list and archive: one-shot, re-read whenever the dashboard is shown ──
  useEffect(() => {
    let active = true;

    listProjectMetas()
      .then((next) => {
        if (!active) return;
        setMetas(next);
        // Cleared on success rather than eagerly at the top of the effect. A previous failure's
        // message stays up while the retry is in flight, which is when it is still true.
        setLoadError(null);
      })
      .catch(() => {
        if (!active) return;
        setMetas([]);
        setLoadError("The project list could not be loaded. Check your connection and try again.");
      });

    // No eager `setArchiveLoading(true)` here: it starts true, and each fetch settles it. On a refresh
    // the list that is already up stays up until the new one lands, rather than flashing a spinner over
    // data that is about to be replaced by the same data.
    listArchivedProjects()
      .then((next) => {
        if (!active) return;
        setArchived(next);
        setArchiveLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setArchived([]);
        setArchiveLoading(false);
      });

    return () => {
      active = false;
    };
  }, [refreshKey]);

  // ── Per-project overlay subscriptions ──
  //
  // Keyed on the joined id list rather than on `metas` itself, so a re-read that returns the same
  // projects does not tear down and re-attach every listener. Each project's callback replaces only
  // its own entry, and `sameOverlays` drops the snapshots that carry no change — without it every
  // snapshot for any project would produce a new state object and re-render the whole grid, since
  // nothing in this tree is memoized.
  const projectIds = useMemo(() => (metas ?? []).map((m) => m.id), [metas]);
  const projectIdKey = projectIds.join(",");

  useEffect(() => {
    if (projectIds.length === 0) return;
    // Captured for the cleanup below, which must prune exactly the ids this run subscribed to rather
    // than whatever `projectIds` has become by the time it runs.
    const ids = projectIds;
    const unsubscribes = ids.map((id) =>
      subscribeToProjectOverlays(id, (overlays) => {
        setOverlaysById((prev) => {
          const existing = prev[id];
          if (existing && sameOverlays(existing, overlays)) return prev;
          return { ...prev, [id]: overlays };
        });
      })
    );
    return () => {
      unsubscribes.forEach((unsubscribe) => unsubscribe());
      // Drop the cached overlays for the set of projects this teardown covers, so a project that has
      // been removed does not keep its entry for the life of the session. Done here, on the way out,
      // rather than in an effect body that re-derives the same thing from `projectIds`: nothing reads
      // a stale entry either way — `projects` is built from `metas` and falls back to
      // `EMPTY_OVERLAYS` — so this is about not holding the memory, and teardown is when that is known.
      const covered = new Set(ids);
      setOverlaysById((prev) => {
        const kept = Object.keys(prev).filter((id) => covered.has(id));
        if (kept.length === Object.keys(prev).length) return prev;
        return Object.fromEntries(kept.map((id) => [id, prev[id]]));
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectIdKey]);

  const projects = useMemo((): ProjectSummary[] => {
    return (metas ?? []).map((meta) => {
      const overlays = overlaysById[meta.id] ?? EMPTY_OVERLAYS;
      return { meta, overlays, stats: computeProjectStats(meta, overlays) };
    });
  }, [metas, overlaysById]);

  const liveProjectIds = useMemo(() => new Set(projectIds), [projectIds]);

  // Through the shared resolver in `lib/teamBank.ts`, which `AppShell` also uses, so "which member am
  // I" has one answer rather than one per view. See `findMemberByEmail` for what it is careful about.
  const me = useMemo(() => findMemberByEmail(teamMembers, userEmail), [teamMembers, userEmail]);

  /**
   * Whether "who am I" is still an open question, as opposed to answered with "nobody".
   *
   * `me` is null in two completely different situations and `MyAssignments` has to say different
   * things about them: the bank snapshot has not arrived yet (every dashboard open, for a moment), or
   * it has and this user genuinely is not in it. An empty bank means the former — `ensureTeamMember`
   * writes an entry on first sign-in, so a signed-in reader is always in a loaded bank.
   */
  const identityPending = !me && !!userEmail && teamMembers.length === 0;

  /**
   * Whether any project's assignment overlays are still outstanding.
   *
   * Same distinction as above, one level down: before its overlays land a project falls back to
   * `EMPTY_OVERLAYS`, which is indistinguishable from a project nobody is assigned to. The grid does
   * not care — it draws an empty wheel either way and fills in — but "nothing is assigned to you" is a
   * statement, and making it before the data is in is just wrong.
   *
   * An id present in `overlaysById` means that project's five listeners have all reported at least
   * once; `subscribeToProjectOverlays` guarantees that one call even when nothing differs from empty,
   * which is what makes this test meaningful for an unstaffed project.
   */
  const overlaysPending = useMemo(
    () => projectIds.some((id) => !(id in overlaysById)),
    [projectIds, overlaysById]
  );

  // Only members who actually own something appear in the filter, so the dropdown describes this
  // dashboard rather than the whole team bank.
  const ownerOptions = useMemo(() => {
    const ids = new Set<string>();
    for (const p of projects) for (const id of ownerIdsOf(p.overlays)) ids.add(id);
    return teamMembers
      .filter((m) => ids.has(m.id))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [projects, teamMembers]);

  /**
   * The owner filter actually in force.
   *
   * If the filtered owner stops owning anything, this falls back to all rather than showing an empty
   * grid with no explanation — the same fallback, and the same shape, as the inspector's
   * `effectiveFilters`. Derived rather than corrected in an effect: an effect renders the empty grid
   * once before clearing it, which is the very thing the fallback exists to avoid.
   */
  const effectiveOwnerFilter = useMemo(
    () => (ownerFilter && ownerOptions.some((m) => m.id === ownerFilter) ? ownerFilter : ""),
    [ownerFilter, ownerOptions]
  );

  const visibleProjects = useMemo(() => {
    const filtered = projects.filter(({ meta, overlays, stats }) => {
      if (effectiveOwnerFilter && !ownerIdsOf(overlays).includes(effectiveOwnerFilter)) return false;
      if (statusFilter === "complete" && !stats.complete) return false;
      if (statusFilter === "in-progress" && stats.complete) return false;
      if (statusFilter === "overdue" && !isOverdue(meta, stats)) return false;
      return true;
    });

    const sorted = [...filtered];
    sorted.sort((a, b) => {
      switch (sortKey) {
        case "dueDate": {
          // Projects with no due date sort last rather than first, so an unscheduled project never
          // outranks one that is actually due.
          const aDue = a.meta.dueDate ? Date.parse(a.meta.dueDate) : Number.POSITIVE_INFINITY;
          const bDue = b.meta.dueDate ? Date.parse(b.meta.dueDate) : Number.POSITIVE_INFINITY;
          if (aDue !== bDue) return aDue - bDue;
          return a.meta.filename.localeCompare(b.meta.filename);
        }
        case "progress":
          if (a.stats.approvedFraction !== b.stats.approvedFraction) {
            return a.stats.approvedFraction - b.stats.approvedFraction;
          }
          return a.meta.filename.localeCompare(b.meta.filename);
        case "filename":
          return a.meta.filename.localeCompare(b.meta.filename);
        case "uploadedAt":
        default:
          return b.meta.uploadedAt - a.meta.uploadedAt;
      }
    });
    return sorted;
  }, [projects, effectiveOwnerFilter, statusFilter, sortKey]);

  // Selection is kept as ids, so it survives a re-read of the project list — but a project that has
  // been filtered out of view must not stay silently selected and then get bulk-assigned.
  const visibleIds = useMemo(() => visibleProjects.map((p) => p.meta.id), [visibleProjects]);
  const effectiveSelection = useMemo(
    () => selectedIds.filter((id) => visibleIds.includes(id)),
    [selectedIds, visibleIds]
  );

  const toggleSelected = useCallback((projectId: string) => {
    setSelectedIds((prev) =>
      prev.includes(projectId) ? prev.filter((id) => id !== projectId) : [...prev, projectId]
    );
  }, []);

  // ── Writes ──

  const reportWriteFailure = useCallback(
    (what: string) => {
      onError(
        `${what} may not have saved`,
        "Your change is shown here, but it may not have reached the server. Check your connection, then make the change again to be sure it sticks."
      );
    },
    [onError]
  );

  const handleChangeOwners = useCallback(
    (projectId: string, memberIds: string[]) => {
      const previous = ownerIdsOf(overlaysById[projectId] ?? EMPTY_OVERLAYS);
      // No optimistic update: owners live in a subscribed map, so the change comes back through the
      // listener within a tick, and RTDB reflects a local write locally before the server confirms it.
      setProjectAssignees(projectId, memberIds, previous).catch(() =>
        reportWriteFailure("Team assignment")
      );
    },
    [overlaysById, reportWriteFailure]
  );

  const handleChangeDueDate = useCallback(
    (projectId: string, isoDate: string | null) => {
      // Due dates live in the one-shot metadata rather than in a subscribed map, so nothing will tell
      // this view about the change. Update locally and let the toast be the only sign if it failed.
      setMetas((prev) =>
        prev
          ? prev.map((meta) => (meta.id === projectId ? { ...meta, dueDate: isoDate } : meta))
          : prev
      );
      setDueDate(projectId, isoDate).catch(() => reportWriteFailure("Due date"));
    },
    [reportWriteFailure]
  );

  /**
   * The staged owners actually in play.
   *
   * Gated on the selection so an abandoned batch cannot come back: the bar unmounts when the selection
   * empties, and without this the names staged for it would still be here the next time it appeared.
   * Derived rather than cleared in an effect, which would render the stale names once on the way past.
   */
  const bulkOwnerIds = useMemo(
    () => (effectiveSelection.length > 0 ? stagedOwnerIds : []),
    [effectiveSelection.length, stagedOwnerIds]
  );

  /**
   * Add the staged owners to every selected project, leaving the owners each already has in place.
   *
   * Staged rather than applied per pick, because applying on each `onChange` ended the interaction
   * after one owner: clearing the selection unmounted the bulk bar, and the open picker with it, so a
   * second name could not be added without selecting the projects again. The picker now holds a real
   * `value`, which is also what re-enables its own "Clear all", and the selection is cleared once
   * here — after the writes, when the bar has done its job.
   */
  /**
   * Report a completed project's deal outcome.
   *
   * Patched locally first so the dropdown answers the click, then written. **Reverted** on failure,
   * unlike the session writes in `AppShell` which leave the change on screen behind a toast: those are
   * edits the reader can see for themselves in the document, whereas this is a single word whose only
   * evidence is the control itself. Left showing "Won" after a failed write, it would be indistinguishable
   * from a saved "Won".
   *
   * Takes `archived` as a dependency to read the value it may have to put back. Nothing in this tree is
   * memoized, so a stable identity would buy nothing here.
   */
  const handleChangeDealStatus = useCallback(
    (archiveId: string, status: DealStatus) => {
      const previous = archived.find((entry) => entry.id === archiveId)?.dealStatus ?? "submitted";
      const patch = (next: DealStatus) =>
        setArchived((prev) =>
          prev.map((entry) => (entry.id === archiveId ? { ...entry, dealStatus: next } : entry))
        );

      patch(status);
      setDealStatus(archiveId, status).catch(() => {
        patch(previous);
        onError(
          "Status not saved",
          "The deal status could not be saved for the team, so it has been put back. Check your connection, then set it again."
        );
      });
    },
    [archived, onError]
  );

  const handleBulkAssign = useCallback(() => {
    if (bulkOwnerIds.length === 0 || effectiveSelection.length === 0) return;
    for (const projectId of effectiveSelection) {
      const previous = ownerIdsOf(overlaysById[projectId] ?? EMPTY_OVERLAYS);
      const merged = Array.from(new Set([...previous, ...bulkOwnerIds]));
      setProjectAssignees(projectId, merged, previous).catch(() =>
        reportWriteFailure("Bulk assignment")
      );
    }
    setStagedOwnerIds([]);
    setSelectedIds([]);
  }, [bulkOwnerIds, effectiveSelection, overlaysById, reportWriteFailure]);

  // ── Render ──

  if (metas === null) {
    return (
      <main className="app-main overview">
        <div className="overview__loading">
          <i className="p-icon--spinner u-animation--spin p-icon--large" aria-hidden></i>
          <p className="u-text--muted u-no-margin--bottom">Loading projects…</p>
        </div>
      </main>
    );
  }

  return (
    <main className="app-main overview">
      <div className="overview__head">
        <div>
          <h2 className="p-heading--4 u-no-margin--bottom">Overview</h2>
        </div>
        <div className="overview__tabs">
          {/* The same underline tabs as the Cards/List switch below, brand orange bar and all — see
              `ModeToggle`. These two were filled buttons, which put them in the same visual register as
              the two *actions* beside them and left the pair reading as four buttons in a row rather
              than as one switch and two actions. */}
          <ModeToggle
            className="overview__tab-toggle"
            ariaLabel="Dashboard section"
            value={tab}
            onChange={setTab}
            options={TAB_OPTIONS}
          />
          {/* An action, not a third tab, so deliberately no `aria-pressed`: the two above are a
              mutually-exclusive pair, and a third one permanently unpressed is announced as a tab
              nobody can select. `file-loader__button` is what matches the 1.625rem height and square
              corners of Manage Users beside it. `is-light` on the icon because `--positive` is a dark
              green fill. */}
          <button
            type="button"
            onClick={onNewProject}
            className="p-button--positive is-dense u-no-margin--bottom file-loader__button overview__new-project"
          >
            <i className="p-icon--plus is-light" aria-hidden></i> New project
          </button>
          {/* The global user bank — who is and is not in the tool at all. Moved here from the Collab
              UI header, where it was both the wrong scope for that view and unreachable from this
              tab. Per-project team is `ProjectTeamPanel`, over in the header. */}
          <ManageUsersPanel
            teamMembers={teamMembers}
            isAdmin={isAdmin}
            myMemberId={me?.id ?? null}
            onError={onError}
          />
        </div>
      </div>

      {loadError && (
        <div className="p-notification--negative" role="alert">
          <div className="p-notification__content">
            <p className="p-notification__message">{loadError}</p>
          </div>
        </div>
      )}

      <ProjectSummaryStrip projects={projects} archivedCount={archived.length} />

      {tab === "mine" ? (
        <MyAssignments
          me={me}
          identityPending={identityPending}
          overlaysPending={overlaysPending}
          projects={projects}
          onOpenProject={onOpenProject}
        />
      ) : (
        <>
          <div className="overview__controls">
            {/* Divs, not labels: a label around a dropdown forwards every click inside it —
                including a click on one of its options — to the trigger, reopening the list. */}
            <div className="overview__control">
              <span className="u-text--muted p-text--small">Sort by</span>
              <Dropdown
                ariaLabel="Sort by"
                value={sortKey}
                onChange={setSortKey}
                groups={[{ options: SORT_OPTIONS }]}
              />
            </div>

            <div className="overview__control">
              <span className="u-text--muted p-text--small">Owner</span>
              <Dropdown
                ariaLabel="Owner"
                value={effectiveOwnerFilter}
                onChange={setOwnerFilter}
                groups={[
                  {
                    options: [
                      { value: "", label: "Anyone" },
                      ...ownerOptions.map((m) => ({ value: m.id, label: m.name })),
                    ],
                  },
                ]}
              />
            </div>

            <div className="overview__control">
              <span className="u-text--muted p-text--small">Status</span>
              <Dropdown
                ariaLabel="Status"
                value={statusFilter}
                onChange={setStatusFilter}
                groups={[{ options: STATUS_FILTER_OPTIONS }]}
              />
            </div>

            {/* The count sits in the slot the "View" label used to hold: it says what is being shown,
                directly over the control that decides how, so the label was saying nothing the two
                buttons do not already say. `--view` carries the auto margin that used to be on
                `.overview__count`, so the group still ends up hard right. */}
            <div className="overview__control overview__control--view">
              <span className="u-text--muted p-text--small overview__count">
                Showing {visibleProjects.length} of {projects.length}
              </span>
              {/* Underline tabs, the same control as the question card's AI/Edited tabs — see
                  `ModeToggle` — differing only in the colour of the bar, which is brand orange here.
                  Its bar lines up with the bottom border of the three selects beside it; how that
                  holds is in `.overview__view-toggle`. */}
              <ModeToggle
                className="overview__view-toggle"
                ariaLabel="Project view"
                value={viewMode}
                onChange={changeViewMode}
                options={VIEW_MODE_OPTIONS}
              />
            </div>
          </div>

          {effectiveSelection.length > 0 && (
            <div className="overview__bulk">
              <span>
                <strong>{effectiveSelection.length}</strong>{" "}
                {effectiveSelection.length === 1 ? "project" : "projects"} selected
              </span>
              <TeamMemberMultiSelect
                label=""
                value={bulkOwnerIds}
                teamMembers={teamMembers}
                onChange={setStagedOwnerIds}
                emptyLabel="Add owners to selected"
              />
              <button
                type="button"
                onClick={handleBulkAssign}
                disabled={bulkOwnerIds.length === 0}
                className="p-button--positive is-dense u-no-margin--bottom"
              >
                {bulkOwnerIds.length === 0
                  ? "Assign"
                  : `Assign ${bulkOwnerIds.length} to ${effectiveSelection.length}`}
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds([])}
                className="p-button--base is-dense u-no-margin--bottom"
              >
                Clear selection
              </button>
            </div>
          )}

          {projects.length === 0 ? (
            <div className="empty-state">
              <i className="p-icon--file p-icon--xx-large u-text--muted"></i>
              <p className="p-heading--4">No projects yet</p>
              <p className="u-text--muted">
                Open the Collaborative UI and load a JSON file to start a project.
              </p>
            </div>
          ) : visibleProjects.length === 0 ? (
            <div className="empty-state">
              <i className="p-icon--filter p-icon--xx-large u-text--muted"></i>
              <p className="p-heading--4">No projects match these filters</p>
              <button
                type="button"
                onClick={() => {
                  setOwnerFilter("");
                  setStatusFilter("all");
                }}
                className="p-button--link u-no-margin--bottom"
              >
                Clear filters
              </button>
            </div>
          ) : viewMode === "list" ? (
            <div className="project-list">
              {/* Column labels, on the same grid as the rows. The bar and the badge cluster are not
                  self-describing the way a filename is, and this is the only place the list says what
                  the coloured lengths mean. */}
              {/* One cell per track of `.project-list__row`, including the three status bands, which
                  each own a column so a band at zero leaves its slot empty rather than shifting the
                  bands after it. Order follows `STATUS_BANDS`.

                  Every title reads from the left edge of its own column, and so does the cell under it.
                  What is anchored to the row's right edge is the group of columns, not the text inside
                  them — that comes from the name being the only elastic track. */}
              <div className="project-list__row project-list__head" aria-hidden>
                <span></span>
                <span className="u-text--muted p-text--small">Project</span>
                <span className="u-text--muted p-text--small">Progress</span>
                {STATUS_BANDS.map((band) => (
                  <span key={band.key} className="u-text--muted p-text--small project-list__band-head">
                    {band.short}
                  </span>
                ))}
                <span className="u-text--muted p-text--small">Team</span>
                <span className="u-text--muted p-text--small">Due</span>
              </div>
              {visibleProjects.map((project) => (
                <ProjectListRow
                  key={project.meta.id}
                  project={project}
                  teamMembers={teamMembers}
                  opening={openingProjectId === project.meta.id}
                  selected={effectiveSelection.includes(project.meta.id)}
                  onToggleSelected={toggleSelected}
                  onOpen={onOpenProject}
                  onChangeOwners={handleChangeOwners}
                  onChangeDueDate={handleChangeDueDate}
                />
              ))}
            </div>
          ) : (
            <div className="project-grid">
              {visibleProjects.map((project) => (
                <ProjectCard
                  key={project.meta.id}
                  project={project}
                  teamMembers={teamMembers}
                  opening={openingProjectId === project.meta.id}
                  selected={effectiveSelection.includes(project.meta.id)}
                  onToggleSelected={toggleSelected}
                  onOpen={onOpenProject}
                  onChangeOwners={handleChangeOwners}
                  onChangeDueDate={handleChangeDueDate}
                  onShowCompleted={showCompleted}
                />
              ))}
            </div>
          )}

          <div ref={completedRef} className="overview__completed-anchor">
            <CompletedProjectsList
              archived={archived}
              loading={archiveLoading}
              liveProjectIds={liveProjectIds}
              onOpenProject={onOpenProject}
              onChangeDealStatus={handleChangeDealStatus}
              onError={onError}
            />
          </div>
        </>
      )}
    </main>
  );
}
