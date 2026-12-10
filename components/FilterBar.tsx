"use client";

import Dropdown from "./Dropdown";
import ModeToggle from "./ModeToggle";
import type {
  Filters,
  FilterStatus,
  PersonFilterOption,
  PriorityFilterOption,
  SectionInfo,
} from "@/lib/types";

interface Props {
  filters: Filters;
  sections: SectionInfo[];
  personFilterOptions: PersonFilterOption[];
  /** Empty for a file the LLM judge never scored, which hides the group. */
  priorityFilterOptions: PriorityFilterOption[];
  onChange: (filters: Filters) => void;
  resultCount: number;
  totalCount: number;
  /** Cards still on screen although they no longer match; Refresh drops them. */
  staleCount: number;
  onRefresh: () => void;
}

// "Approved" means human-approved, not "the model produced an answer". Questions that have an answer
// nobody has signed off on yet are only reachable through "All".
const STATUS_OPTIONS: readonly { value: FilterStatus; label: string }[] = [
  { value: "all", label: "All" },
  { value: "approved", label: "Approved" },
  { value: "unanswered", label: "Unanswered" },
];

export default function FilterBar({
  filters,
  sections,
  personFilterOptions,
  priorityFilterOptions,
  onChange,
  resultCount,
  totalCount,
  staleCount,
  onRefresh,
}: Props) {
  const hasActiveFilters =
    filters.status !== "all" || filters.section !== "" || filters.search !== "";

  const assignmentOptions = personFilterOptions.filter((opt) =>
    opt.value.startsWith("assignee:")
  );
  const reviewOptions = personFilterOptions.filter((opt) =>
    opt.value.startsWith("reviewer:")
  );

  function setStatus(status: FilterStatus) {
    onChange({ ...filters, status });
  }

  function setSection(section: string) {
    onChange({ ...filters, section });
  }

  function setSearch(search: string) {
    onChange({ ...filters, search });
  }

  function clearFilters() {
    onChange({ status: "all", section: "", search: "" });
  }

  return (
    <div className="filter-bar-wrapper">
      <div className="filter-bar">

        {/* Status filter, as underline tabs like every other toggle in the app. The active bar takes
            the status's own colour — orange for All, green for Approved, red for Unanswered, the
            colours the segmented buttons used to fill with — through the `--<status>` modifier, which
            sets `--underline-tabs-bar` for whichever tab is selected. */}
        <ModeToggle
          ariaLabel="Filter questions by status"
          options={STATUS_OPTIONS}
          value={filters.status}
          onChange={setStatus}
          className={`filter-bar__status filter-bar__status--${filters.status}`}
        />

        {/* One dropdown for section, person and priority. Groups come and go with what the file
            has: priority whenever it was judged (first — it is the triage list), assignee and reviewer
            whenever someone holds a section. The list is the shared `Dropdown`, so it is capped and
            scrolls like every other dropdown, and long labels ellipse instead of widening it. */}
        <Dropdown
          ariaLabel="Filter questions"
          value={filters.section}
          onChange={setSection}
          className="filter-bar__select"
          groups={[
            { options: [{ value: "", label: "All sections" }] },
            ...(priorityFilterOptions.length > 0
              ? [{ label: "Filter by LLM attention priority", options: priorityFilterOptions }]
              : []),
            ...(assignmentOptions.length > 0
              ? [
                  {
                    label: "Filter by assignee",
                    options: assignmentOptions.map((o) => ({ ...o, selectedLabel: `Assignee: ${o.label}` })),
                  },
                ]
              : []),
            ...(reviewOptions.length > 0
              ? [
                  {
                    label: "Filter by reviewer",
                    options: reviewOptions.map((o) => ({ ...o, selectedLabel: `Reviewer: ${o.label}` })),
                  },
                ]
              : []),
            // sec.label already reads as a heading ("Section 3.2", "Active Directory"), so verbatim.
            {
              label: "Filter by section",
              options: sections.map((sec) => ({ value: sec.key, label: sec.label })),
            },
          ]}
        />

        {/* Search input */}
        <div className="p-search-box filter-bar__search">
          <input
            type="search"
            placeholder="Search questions and answers…"
            value={filters.search}
            onChange={(e) => setSearch(e.target.value)}
            className="p-search-box__input"
          />
          {filters.search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="p-search-box__reset"
            >
              <i className="p-icon--close">
                <span className="u-off-screen">Clear search</span>
              </i>
            </button>
          )}
        </div>

        {/* Result count + clear. Every piece of this group keeps one width whatever the filter state,
            because the search box takes what is left of the line: when "Clear filters" appeared and the
            count grew a digit, the search box visibly shrank each time a section was picked. */}
        <div className="filter-bar__results">
          <span className="u-text--muted p-text--small filter-bar__count">
            {resultCount} / {totalCount}
          </span>
          {/* Always present, so the row never changes width as cards stop matching; blanked out while
              there is nothing to drop. How many no longer match is on hover (a tooltip on the wrapper,
              since a disabled button gets no hover events of its own). */}
          <span className="p-tooltip--btm-right filter-bar__refresh-wrap">
            <button
              type="button"
              onClick={onRefresh}
              disabled={staleCount === 0}
              className="p-button--link u-no-margin--bottom filter-bar__refresh"
              aria-label={`Refresh: ${staleCount} no longer ${staleCount === 1 ? "matches" : "match"} the filter`}
            >
              Refresh
            </button>
            <span className="p-tooltip__message" role="tooltip" aria-hidden>
              {staleCount} no longer {staleCount === 1 ? "matches" : "match"}
            </span>
          </span>
          {/* Always rendered, hidden rather than removed while there is nothing to clear, so its room is
              held (`visibility: hidden`, Vanilla rule 5) and taken out of the tab order and the
              accessibility tree while hidden. */}
          <button
            type="button"
            onClick={clearFilters}
            disabled={!hasActiveFilters}
            aria-hidden={!hasActiveFilters}
            tabIndex={hasActiveFilters ? undefined : -1}
            className={`p-button--link u-no-margin--bottom${hasActiveFilters ? "" : " header-meta__hidden"}`}
          >
            Clear filters
          </button>
        </div>
      </div>
    </div>
  );
}
