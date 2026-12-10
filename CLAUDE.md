# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev      # Start dev server at http://localhost:3000
npm run build    # Production build (also runs the TypeScript check)
npx tsc --noEmit # Type check on its own
npm run lint     # eslint . — flat config in eslint.config.mjs (`next lint` was removed in Next 16)
```

All three are gates. `npm run lint` in particular: it enforces `react-hooks/set-state-in-effect`, which
this codebase breaks easily — the dashboard and the question card both grew several violations while the
lint script was broken and nobody could see them. Where an effect genuinely has to set state (a
`localStorage` read that must not run during a prerender, say) the convention is an
`// eslint-disable-next-line react-hooks/set-state-in-effect -- <reason>` rather than a silent exception.

There are no tests in this project. Verify by hand with `npm run dev`.

## What this app does

RAG Snap UI is a Next.js app for managing and reviewing RAG (Retrieval-Augmented Generation) Q&A
result files, which the app calls **projects**. Users sign in with Google (@canonical.com accounts
only). A lead uses the **Overview** dashboard to see every project in flight, assign owners, set due
dates and watch live progress; reviewers open a project in the **Collaborative UI** to browse questions
by section, filter/search, inline-edit answers, rate them, approve them, and export the results as CSV.
All work syncs live between everyone with the project open.

## Architecture

### Entry point

`app/page.tsx` renders `<AuthGate />`, which handles Firebase auth state and shows either
`<LoginScreen />` or `<AppShell />`. `app/import/page.tsx` renders `<ImportHandoff />`, a postMessage
receiver for batches handed off from a local tool (the snap). It bypasses `AuthGate` and observes auth
itself.

**The handoff saves, ACKs, then configures, in that order, and the order is the contract.** The batch is
written with `saveFile` on accept and `HANDOFF_ACK` goes back as soon as that write lands, so the sender
is never left waiting on a human. Only then does the shell open the shared `NewProjectModal` over it —
through `initialProjectSetup`, which stages a project whose record *already exists*, so submitting
configures it (`setDueDate` + a seeded room) instead of creating it again. Backing out is a **discard**
on this path: the record is already in the bank, so cancelling removes it.

Two things in that seam are load-bearing:

- **Read `saveFile`'s result.** It does not throw for the outcomes that write nothing — it *returns*
  them. Discarding it is what let a `duplicate` or a `filenameConflict` be ACKed as a durable save.
  `filenameConflict` now answers `HANDOFF_ERROR` and stores nothing; `duplicate` is ACKed (that content
  *is* in the bank) and offers the project it turned out to be, via the app's own `?doc=` entry.
- **The handoff tab gets a real `docId`**, from the submit that seeds its room. It did not before, so
  `ensureSession` never ran and `writeToSession` short-circuited: every rating, edit and approval made in
  a handed-off tab was dropped in silence and lost on reload.

### Views

`AppShell` switches between four views with `activeView: ActiveView` (`"overview" | "inspector" |
"database" | "admin"`, the type declared in `components/Header.tsx`). The sidebar sets it.

**"overview" is the landing view.** Each view is mounted on first visit and then kept mounted, hidden
with `u-hide` rather than unmounted, so its subscriptions and scroll position survive a switch — see
`hasVisitedOverview` / `hasVisitedDatabase` / `hasVisitedAdmin`. Per-view scroll offsets live in the
`scrollPositions` ref.

`Header` renders *outside* that toggle and is hidden on `"overview"` and `"admin"`: it is the open
document's toolbar (file loader, filename, Share, Export, counts) and has nothing to say on the
dashboard or on the Admin tab.

### State

Document state lives in `components/AppShell.tsx` and flows down as props — no context, no state
library:

- `data: ParsedQAFile | null`, `filename: string | null`
- `editedAnswers: Record<string, string>` — `item.id → edited text`
- `ratings: Record<string, number>` — `item.id → 1–5 stars`
- `contextUrls: Record<string, string>` — `item.id → URL`; **read-only, no writer** (see below)
- `itemStatus: Record<string, ItemStatus>` — `item.id → "approved"`
- `sectionAssignees` / `sectionReviewers: Record<string, string>` — section key → `TeamMember.id`
- `projectAssignees: Record<string, true>` — the open project's owners. Read **and written** here: the
  inspector needs it because owners gate who a section may name, and the header's **Manage Team
  Members** panel edits that roster (`handleChangeProjectOwners`, through `writeToSession`). The
  dashboard's owner pickers write the same node. Two writers is safe because `setProjectAssignees` is a
  per-key merge patch — each id written as `true` or an explicit `null` — so two views changing
  different owners at once say nothing about each other's keys. **Do not patch local state on that
  write**: owners are a subscribed map, so the echo updates the screen (see `writeToSession`)
- `comments: Record<string, QuestionComment[]>` — `item.id → thread`, oldest first; **snapshot-only**, no
  optimistic copy (see Comments below)
- `teamMembers: TeamMember[]` — the global team bank (not part of `SessionState`)
- `filters: Filters` — read through `effectiveFilters`, which drops a person filter whose option has
  gone rather than showing an empty list. `OverviewView` does the same with `effectiveOwnerFilter`
- **The filter dropdown** is the shared `Dropdown` (see Vanilla rule 8). Person options are the bare
  name, under "Filter by assignee" / "Filter by reviewer"; the closed box says "Assignee: …" /
  "Reviewer: …" (`selectedLabel`), since the name alone would not say which.
- **A card that stops matching the filter is kept, not dropped.** Matching is recomputed on every
  change (an approval, a resolved judge comment, a collaborator's reassignment), and removing a card the
  moment it stopped matching pulled it out from under its reader. `keptMatches` holds every id that has
  matched under the current `filterKey` (doc + filters + `filterRefresh`); a kept id that no longer
  matches is rendered with a "No longer matches filter" badge (`question-card--stale`, dashed and faded).
  Changing or clearing the filter, opening another doc, or the filter bar's inline **Refresh** (a link
  like Clear filters, always present, disabled at zero, with "N no longer match" in a hover tooltip)
  starts the set again from what matches now. It is adjusted during render, not
  in an effect, so no render ever drops a card first. The `N / M` count is matches only
- `override` / `viewState` — which cards are expanded and which sections are collapsed, per doc
- `darkMode: boolean` (persisted to `localStorage`)
- `docId: string | null` — the open project; **also its session id** (see below)

There is no echo suppression on remote snapshots. Every snapshot is applied, including the echo of the
app's own write: RTDB reflects local writes locally before the server confirms them, so an echo can
never carry a stale value, and writes are per field so an echo for one item cannot clobber another.
`sameMap` keeps the no-op echoes from causing renders.

Card expansion and section collapse live in `lib/expansion.ts`, persisted to `localStorage` per `docId`
(most-recently-touched first, capped at 25 docs). Deliberately **not** synced to the session — it is one
reader's view of the doc, and syncing it would let someone's collapse close a card another person was
reading. `override` holds the doc it belongs to alongside its state, so a stale entry cannot be applied
to the wrong doc across a switch.

The dashboard holds its own state in `components/OverviewView.tsx` rather than in `AppShell`.

### Firebase

- **Auth** (`lib/auth.ts`, `lib/firebase.ts`): Google Sign-In restricted to `@canonical.com`, enforced
  in `signInWithGoogle`.
- **RTDB**: seven top-level nodes — `/savedFiles`, `/savedFileData`, `/sessions`, `/teamMembers`,
  `/archivedProjects`, `/admins`, `/presence` (plus `/rfpDatabase` for the unrelated RFP search view).

**A project's session id is its saved-file id.** `sessions/<id>` and `savedFiles/<id>` share a key, so
opening the same project always joins the same room instead of minting a new one. `ensureSession` seeds
the room via `runTransaction` (idempotent, and safe when two people open a project at once);
`subscribeToSession` listens with `onValue`; the granular writers (`updateAnswer`, `updateItemStatus`,
`setProjectAssignees`, …) each write one field.

Sharing is a URL: `?doc=<id>`. `AppShell` reads it on mount and fetches the document from
`savedFiles/<id>` rather than waiting on a room snapshot, so a link works even for a project whose room
was never seeded.

**`handleLoad` clears the overlays only when the doc id actually changes** (`docIdRef.current !==
loadedDocId`), and that guard is load-bearing. `setDocId` bails out on an unchanged value, so the
subscription effect does not re-run, and `onValue` has already delivered its initial snapshot and has no
*change* to re-send — nothing would refill what was cleared. Re-opening the doc already on screen (what
clicking it on the dashboard does) therefore used to blank owners, approvals and section assignees until
somebody else happened to write something. The overlays on screen already belong to that doc, so a
re-open has nothing to clear.

RTDB forbids `.`, `$`, `#`, `[`, `]` and `/` in keys, so item ids like `"1.1"` are stored encoded.
**`encodeKey`/`decodeKey` are exported from `lib/session.ts` — use them. Do not hand-roll a second
codec.** `%` is escaped first and unescaped last, so the mapping stays reversible for a key that already
contains a percent sequence. `/` is the one that matters most: RTDB reads it as a path separator and
silently *nests* the value instead of rejecting it, and section keys can come from producer-supplied
labels like `"Security/Compliance"`. `projectAssignees` is the exception: it is keyed by `TeamMember.id`,
a sanitized email, which needs no encoding.

### Projects: `/savedFiles` + `/savedFileData`

`savedFiles/<pushId>` holds `filename`, uploader details, `contentHash`, plus dashboard metadata:
`itemCount`, `aiUnansweredIds`, `dueDate`, `exportedAt`/`exportedBy`/`exportedByEmail`.

**The document itself lives at `savedFileData/<pushId>`, keyed the same.** RTDB returns the whole
subtree under any path you read, so a document stored *on* the record made every list of the bank
transfer every document in it — `subscribeToSavedFiles` did that live, again on each upload, removal,
due-date edit and export stamp. Nesting it deeper would not have helped; only reading a different path
does. Both are written and removed in single multi-path `update`s at the root, so a record cannot exist
without its document or outlive it.

Records written before the split still carry an inline `data` child. `getSavedFile` falls back to it,
and `listProjectMetas` migrates each one as it meets it (`migrateInlineData`), so the expensive shape
drains away rather than needing a script. **Read a document only through `getSavedFile`** — never
`savedFiles/<id>/data` directly, or you will miss the migrated ones.

`saveFile` refuses duplicates two ways, and the difference matters: a matching `contentHash` means the
bank already holds this document (open `existingId`), whereas a matching *filename* with different
content means a different document owns that name (nothing safe to open — surface the clash).

**A project's name is the record's `filename`, and it is editable.** `NewProjectModal` seeds a Project
name field from the incoming file's name; the picked-file path simply mints the record with whatever
came back, and the snap-handoff path — whose record already exists — goes through `renameSavedFile`.
That function repeats `saveFile`'s filename-uniqueness check (excluding itself) before writing, because
renaming is otherwise the way around it, and it writes through `updateExistingDoc` so a record someone
removed meanwhile is not resurrected as a ghost holding nothing but a name. The rename is **awaited**
before the project opens, unlike the due date beside it: it can be refused, and reporting a clash after
the project is already on screen would leave it showing a name it was not saved under. There is no
rename control anywhere else — the name is chosen once, at setup.

`itemCount` and `aiUnansweredIds` are **denormalized on purpose**, so the dashboard can size its status
bands without loading any document. Records predating them are backfilled once by `listProjectMetas`.

**Never `update()` a `savedFiles/<id>` record to edit it.** RTDB creates the node when it is absent, so
editing a project someone else removed writes a partial ghost with no `filename` and no `uploadedAt`.
Go through `updateExistingDoc`, which aborts in a `runTransaction` when the record is gone; the read
paths also skip records too partial to draw.

### The Overview dashboard and its bandwidth rule

**Never read `data` to render the dashboard.** With thirty projects on screen that would transfer the
whole corpus twice over. The split:

- `listProjectMetas()` (`lib/savedFiles.ts`) — **one-shot** metadata read, cheap now that documents live
  under `/savedFileData`. Still one-shot rather than watched: the project list changes only through
  actions the app itself takes, so `AppShell` bumps `overviewRefreshKey` on each entry to the tab (and
  after an export) to re-read it instead of holding a listener open.
- `subscribeToProjectOverlays()` (`lib/projects.ts`) — **live**, five small child-path listeners per
  project: `itemStatus`, `editedAnswers`, `ratings`, `sectionAssignees`, `projectAssignees`. Never
  `data`. `editedAnswers` is the one heavy member and is needed anyway — see the status model below.
  **It calls back once as soon as all five listeners have delivered a first snapshot, whether or not
  anything differed from empty.** That single exception to the change filter is what lets a caller tell
  "no assignments" from "not loaded yet": a room with no `sectionAssignees` and no `projectAssignees`
  reports `{}` for every key, `sameMap` finds no change, and without it `onUpdate` would never fire at
  all — so an id's presence in `overlaysById` is a meaningful "settled" test. The settle is reported
  after the *last* key arrives, so it is one extra call per project on mount, not five. `settled` is a
  Set of keys rather than a countdown, because a key firing twice before another fires once must not
  count twice.
- `sameOverlays` / `sameMap` guard re-renders. **Nothing in this tree is memoized**, so an unguarded
  snapshot re-renders the whole grid.

### Cards and list are two renderers over one pipeline

**Both of the dashboard's switches are `ModeToggle`** — `tab: "projects" | "mine"` in the header and
`viewMode: "cards" | "list"` in the controls row. The tab pair used to be filled
`p-button--brand`/`--base` buttons, which put them in the same visual register as the two *actions*
beside them (New project, Manage Users) and left the header reading as four buttons rather than one
switch and two actions. One component means one `aria-pressed` pair and one bar treatment, so the two
switches cannot drift. Both set `--underline-tabs-bar` to brand orange; the tab toggle skips
`.overview__view-toggle`'s grid equalisation, because it sits in a free-flowing header row rather than in
a control column whose width its halves have to share.

`viewMode: "cards" | "list"` in `OverviewView` picks between `ProjectCard` in a grid and
`ProjectListRow` in a list. Everything upstream is shared — the same `visibleProjects`, the same
`ProjectStats`, the same selection and the same write handlers — so the toggle costs no extra reads and
cannot show different numbers in the two views. Persisted to `localStorage` under `overviewViewMode`,
read in an effect rather than in the initial state because `output: 'export'` prerenders this component
and a stored initial value would not match the prerendered HTML (`AppShell` loads dark mode the same
way). **List is the default** for someone who has never picked; the effect only switches to cards when
that is what is stored.

The list is **not a slimmed-down card**. It carries name, an approved bar, the three status counts,
owners and the due date, and deliberately drops the wheel, export stamp and the Open button — the
filename is the open target. A row that carried everything would be a card again, only narrower. The due
date is the same `DueDateField` as the card's, through the same `onChangeDueDate`: a view that could not
set one sent people back to the cards to do it.

Its grid template lives on **`.project-list__row`, not on the container**, because each row needs its
own border and selected/overdue state and `display: contents` would discard both. Repeating the template
is what aligns the columns down the page, and it is why **no track is `auto`** — `auto` sizes itself per
row and staggers the values. The widths are custom properties on `.project-list` — `--list-col-select`,
`--list-col-name`, `--list-col-bar`, `--list-col-approved`, `--list-col-ready`, `--list-col-unanswered`,
`--list-col-team`, `--list-col-due` — so the header row, the project rows and the narrow-screen flex bases all read them
from one place.

**The name is the only elastic track** (`minmax(18rem, 1fr)`); every other one is fixed. That is what
puts the whole right-hand group — bar, three bands, team, due — flush against the row's right edge instead of
leaving dead space there, and the name is the right track to absorb it because its content ellipses
anyway. Alignment down the page survives precisely because nothing else is elastic: **a second `1fr`
would break it.**

Note what that does and does not mean: the *group* of columns is anchored to the row's right edge, while
the content of every column — heading and cell alike — reads from that column's own left edge. Both
requested, and they are not in tension. The exception is the three band columns, whose heading and
number-only badge are both centred (`.project-list__band-head`, `.project-list__badge`), so the number
sits under the middle of the word naming it.

Two more consequences worth not undoing:

- **Each status band owns a track**, and `ProjectListRow` renders a badge for every band whether or not
  its count is nonzero. A band at zero keeps its badge and says `0`, untinted and faded
  (`.section-header__block--zero`, as on the cards), so no cell is empty and the bands after it cannot
  slide left out from under their headings. The three tracks are in `STATUS_BANDS` order, and the header row maps the same array — so
  reordering the array means reordering the three tracks in the SCSS with it.
- **A list badge is a number only** — the column heading names the band, and dropping the word is what
  made room for the Due column. The count is padded to three digits (`.project-list__badge-count`:
  `min-width: 3ch`, centred, tabular figures), so every badge in a band draws at one width — `1` is exactly
  as wide as `129`. `min-width`, not `width`, so a fourth digit widens the tile. The band name and count
  are on the badge's `title`. The three band tracks are sized for their *headings*, the widest thing in
  each column.
- **Nothing in the badge cell shrinks** (`.project-list__badge > * { flex: none }`). The cell is a flex
  container, so by default a track a shade too narrow does not overflow visibly — it compresses the badge
  and `white-space: nowrap` cuts the label off inside its own border, which reads as a broken style rather
  than a width needing a quarter-rem more. It hid a too-narrow Approved column once already.
- **The filename truncates on a child, `.project-list__filename-text`**, not on the button. The button is
  a flex container (it also holds the opening spinner) and `text-overflow` applies to block containers
  only, so on the button itself it would clip with no ellipsis. The button carries `min-width: 0` because
  a grid item's automatic minimum size is its content, which would otherwise push past the track.

Below `60rem` the row stops being a grid and becomes a wrapping flex row. Aligned columns are the first
thing to go — the header is hidden there, so there is nothing to align under.

Every `onValue` subscription in this codebase returns **`onValue`'s own unsubscribe**, never
`off(path)` — `off` detaches every listener at that path and so takes down any overlapping
subscription. This bit `subscribeToSession`, `subscribeToSavedFiles` and `subscribeToTeamMembers` in
turn; do not reintroduce it.

### The section header is a grid of fixed slots

`SectionGroup`'s header is a CSS grid in which **every box owns a fixed-width track** — assignee,
reviewer, questions, approved, ready, unanswered, toggle — and the title is the only elastic one
(`minmax(0, 1fr)`, ellipsed, full label on hover). It used to be a wrapping flex row, which sized each box
to its content, so a long name or an extra badge pushed the toggle onto another line and moved it from one
section to the next. The widths are `--section-col-*` custom properties on `.section-header`; the same
reasoning as `.project-list__row` applies, including **no `auto` track**.

- **Counts are of matching cards only.** A card kept after it stopped matching the filter (`staleIds`)
  is not counted, so the header agrees with the filter bar's `N / M`.
- **All three bands always render**, in `STATUS_BANDS` order. A band at zero keeps its box and says `0`,
  but drops its tint and fades (`.section-header__block--zero`), so a slot is never empty and the boxes
  after it never slide. The count is padded to three digits through the shared
  `.project-list__badge-count, .section-header__count` rule — narrowed to two digits in the header, since
  a section holds at most 14 questions — and the slot sets `gap: 0` (the approved tint
  carries a gap for its ✓ on question cards), so every label starts at the same x.
- **No Edited badge on the header.** Edits show on each question card; do not add a fourth count back.
- **The count boxes are sized to their content**, not padded out, so the title gets the room.
- **Three layouts by container query** on `.section-group`: one row above 70rem, two rows (title and
  toggle, then the six boxes) above 61rem, a wrapping row below. The fixed tracks plus gaps come to
  60.625rem, so **the breakpoints move with the widths**. The inspector's `<main>` is `app-main--wide`
  (80rem, the dashboard's width) so the one-row layout is reachable beside the 14rem sidebar.
- The assignee/reviewer names fill their slot and ellipse; the trigger's `title` carries the full name.

### Key data model: three item states

Item ids are producer-supplied strings and carry no guaranteed shape — **do not split one on `.` to
find its section.** What a section is, and which section an item belongs to, is decided by
`lib/sectioning.ts:resolveSections` (see Sectioning below) and looked up through `sectionKeyOf`.
`parseQAFile` accepts both `"results"` and `"result"`, and de-duplicates repeated ids by appending
`.1`, `.2`, … — which injects a `.` into those ids, and is why `chooseIdDelimiter` requires its
delimiter to appear in *every* id rather than watching for a drop in bucket count.

Every item is in exactly one of three states. **Only `approved` is stored** — the other two are
derived, and approval wins over both:

| State | Derivation |
|---|---|
| `approved` | `itemStatus[id] === "approved"` |
| `unanswered` | not approved, `isUnanswered(item.answer)`, and no `editedAnswers[id]` |
| `ready` | everything else — answered, not signed off |

**`itemStatus` replaced a boolean `approvals` node**, and rooms written before that rename still hold
`approvals`. `subscribeToSession` folds it in through `mapLegacyApprovals` — `"approved"` is a
generalization of that `true`, so the mapping is total and no sign-off is lost to the rename. It is
read-only and never written back, so an untouched room keeps its old node and stays readable by any
build still on the old name; a room is only rewritten under `itemStatus` once somebody actually approves
or withdraws in it. **Do not drop that fallback** — it is the only thing standing between the rename and
every approval recorded before it.

`isUnanswered` (`lib/utils.ts`) is a prefix test on `"The provided context does not contain"`.

The bands are disjoint and sum to `itemCount`, which is what lets `ProgressWheel` draw them as one
ring. `computeProjectStats` in `lib/projects.ts` is the single implementation — `SectionGroup` mirrors
the same three buckets for its header badges. **Ratings are independent of approval**: a five-star
answer nobody approved is still `ready`. Do not derive approval from stars.

A human filling a blank makes it `ready`, not `unanswered` — that is why the dashboard needs
`editedAnswers` and not just `itemStatus`.

Unanswered items still have rating disabled (greyed stars).

**A rating is of the AI's answer**, so the rating row sits above Approve and is shown only while the box
shows the AI answer — always before the first edit, then only on the toggle's AI Answer side, and never
while the editor is open (`showRating` in `QuestionCard`). **Edit is disabled until the AI answer is
rated** (`needsRating` → `editBlockedReason`, after the editor lock's reason): every edit starts from a
judgement of what the AI produced. Any rating counts — there is one per question, not per person — and an
unanswered AI answer is exempt, since there is nothing to rate and a blank must still be fillable.

### Who may approve

**Approving a question is the section reviewer's alone** — and only once its comments are resolved (see
Comments). `SectionGroup` computes one
`approveDisabledReason` for the whole section — the reviewer is a property of the section, not of a
question, so every card in it gets the same answer — and `QuestionCard` disables Approve and shows that
string as both the hint text and the tooltip. Two cases block it:

- `sectionReviewers[section]` is unset — **nobody** can approve. An unreviewed section is closed, not
  open: with no reviewer named there is nobody whose sign-off it would be.
- it is set to someone else — only that person can, named in the message.

**Withdrawing approval is deliberately not gated**: anyone signed in can reopen a question, so a stale
approval never waits on whoever happens to hold the reviewer field. Do not "fix" that asymmetry — it is
the requested behaviour. It is **confirmed** instead, through a modal (`confirmingWithdraw` in
`QuestionCard`, mirroring the revert-to-original one): the click is open to everyone, it undoes a
sign-off that may not be the clicker's, and only the reviewer can put it back — so the dialog says
exactly that.

**An approved answer is frozen.** Every writer of `editedAnswers` on the card is withdrawn while
`approved` is true — the Edit button and Revert to original — and a muted
`p-icon--lock-locked` line stands below the answer, pointing at Withdraw approval as the way
back. Sign-off is on the exact text that was signed off on; letting the text change underneath would
leave an approval standing over words the reviewer never read.

**A question cannot be approved mid-edit.** Approve is disabled while this tab has the editor open
(`editing`) or anyone else does (`busy`, from presence), with the reason in `approveBlockedReason`. That
still leaves a race — an approval landing before the editor's presence reached the approver — so when
`approved` flips true, `QuestionCard` also resets `editingRequested` and `revertRequested` during render.
**That reset is load-bearing**: `editing` is derived, so without it the request survived underneath the
approval, and withdrawing the approval reopened the editor with its old draft and republished presence
without ever claiming the lock. In the race, **the draft is discarded**; the alternative is a Save button
that writes over an approved answer. Copy is untouched, and so are **ratings** — a rating is an opinion about
an answer, not a change to it, and the two have always been independent (see the state table above).

The signed-in user's `TeamMember.id` comes from the `me` memo in `AppShell`, which matches `userEmail`
against the team bank rather than sanitizing the email into a key locally (that would be a second copy
of `teamBank`'s codec). It is passed to `SectionGroup` as `myMemberId` and is `undefined` until the bank
snapshot lands, so cards start disabled and enable a moment later rather than the reverse.

**This is a UI restriction, not an enforced one.** `database.rules.json` lets any authenticated
`@canonical.com` user write any `sessions/<id>/itemStatus` child, and the rule cannot express this
check: it would have to derive the section key from the item id, and RTDB rules have no string split.
Enforcing it in the database would mean re-keying `itemStatus` as `<section>/<item>` so a rule could
reach `sectionReviewers/$section` — a data migration, not a rules edit.

### Comments

Every question has a comment thread, under its Approve row (`components/CommentThread.tsx`), for
critiques to address and for a reviewer to say why they will not approve. **Anyone signed in can comment,
resolve and reopen; only a comment's author can delete it** — except that **only the section reviewer can
reopen the LLM judge's comment** (`judgeReopenDisabledReason` in `SectionGroup`, the same gate as
approving). **On an approved question, posting a comment or reopening the judge's withdraws the
approval**, so it goes back to Ready (or Unanswered) — an open comment is what approving waits on, and an
approval standing over one would say "signed off" and "has an issue" at once. Both ask first, in a modal
like Withdraw approval's (`pendingCommentAction` in `QuestionCard`), and the approval is withdrawn only
once the action has gone through: a refused comment returns to its box and leaves the approval standing.
Reopening anybody else's comment withdraws nothing and asks nothing. Open comments list first, oldest first;
resolved ones drop to the bottom, fade, and say who resolved them. **Only the content fades, never the
buttons**: fading the whole box made Reopen look disabled, so it keeps the high-contrast outline with a
`p-icon--restart`, only lightly faded (0.8), and goes to full strength on hover. A card with open comments carries a
translucent orange `N Unresolved` tag in its header (`.section-header__block--comments`) — orange because no
status uses it, with a full-strength orange border so the tint does not read as Unanswered's pink.

```
sessions/<id>/comments/<encodeKey(item.id)>/<pushId> = {
  authorId, authorName, authorPhoto, text, createdAt,
  resolvedAt?, resolvedById?, resolvedByName?          // present only while resolved
}
```

- **Inside the room**, unlike `/presence`: comments change only when someone acts, so riding
  `subscribeToSession` costs nothing, and the existing `sessions/$sessionId` rule covers them — **nothing
  to deploy**. `decodeComments` in `lib/session.ts` turns the node into sorted threads and skips entries
  too partial to draw.
- **Writers** are `addComment`, `setCommentResolved` and `deleteComment` in `lib/session.ts`.
  `setCommentResolved` is a **transaction that aborts on a missing node**, not an `update`: resolving a
  comment its author just deleted would otherwise write back a ghost holding only the resolution fields.
- **No optimistic copy in `AppShell`.** RTDB applies a local write to its cache at once, so the snapshot
  is the only source and there is no second version of a thread to reconcile. `applyRemoteState`
  compares threads by value (`JSON.stringify`), because `sameMap` is shallow and every snapshot decodes
  fresh arrays.
- **Posting clears the box at once, and gives the text back if the server refuses it.** RTDB draws the
  comment into the thread from its local cache straight away (and offline just waits), so clearing is
  right — but a rejected write is withdrawn from the thread, and the comment used to vanish with it.
  `onAdd` returns a promise that rejects, and `CommentThread` restores the text (in front of anything
  typed since). `handleAddComment` does **not** go through `writeToSession`, whose toast says the change
  "is still shown here" — the one thing a refused comment is not.
- **Author details are denormalized** onto each comment, so it still names whoever wrote it after they
  leave the team bank. `revertAssignmentsForMember` does not touch comments.
- **Open comments block approving.** `QuestionCard`'s `approveBlockedReason` adds them after the
  section's own reviewer gate, so the reviewer sees "Resolve the open comment to approve." A new
  comment, or a reopened judge comment, on an approved answer withdraws the approval after confirming
  (above). Withdraw is not gated. Otherwise comments are independent of approval and of the editor lock.
  Like the other gates, author-only delete is a UI restriction; RTDB rules do not enforce it.
- `p-icon--comments` and `p-icon--lock-locked` are not in Vanilla's core set; `globals.scss` opts each in through its mixin, with the
  same `.is-dark` restatement as `p-icon--switcher-dashboard`.

### The LLM judge

rag-snap's answer judge (on its `main`) scores each AI answer 1–5 and writes the verdict into the
results JSON as `results[].judgment` (`confidence`, `rating`, `issues`, `comment`, `error`,
`pre_consistency_confidence`), with a run-level `judge` block. The snap handoff carries it through
untouched. All of it is in `lib/judge.ts`.

- **`parseQAFile` keeps it** as `QAItem.judgment`, normalised (`normalizeJudgment`), and sets
  `ParsedQAFile.judgeModel` when the run was judged — a `judge` block, or any item carrying a verdict.
  In a judged run, an answered question with no usable verdict gets an `error` verdict, so it still
  receives a "something went wrong" comment; an *unanswered* one with no verdict gets nothing and follows
  the unanswered protocol. A file with no judge data parses exactly as before. **The verdict is stored
  without `undefined` keys** — the doc goes to RTDB as-is, and RTDB refuses them.
- **Row references are translated.** The consistency pass names other answers by spreadsheet row
  ("conflicts with row 14", row N = result index N−2); `translateRowRefs` rewrites them to question ids
  across the *whole* comment, because the finding quoted after rag-snap's label is model prose ("Rows 2
  and 3 disagree", "rows 4-6"). A reference is rewritten whole or not at all — a leftover row number
  reads as a question id.
- **The rating is derived, not stored**: `judgeRatingFor` mirrors rag-snap's `RatingFor` — 5 green (good),
  3–4 yellow (check or edit), 1–2 red (fix or answer).
- **The verdict becomes a comment**, seeded by `ensureSession` in the transaction that creates the room,
  at `comments/<encodeKey(item.id)>/judge` (`JUDGE_COMMENT_ID`) — a fixed id, so it can only land once.
  A room that already exists is never touched, so **a project opened before this build never gets
  judge comments**. Author is `JUDGE_AUTHOR_ID` (`llm-judge`), which no `TeamMember.id` can equal, so
  nobody can delete it; resolving is the way to clear it, and only the section reviewer can reopen it. A 5/5 still gets a "high confidence" comment.
  Like any open comment it **blocks approval** until resolved.
- **The badge is a priority, and it follows the comment, not the verdict.** `QuestionCard` shows
  `Priority: High | Medium | Low` — the inverse of confidence (`judgePriorityFor`: 1–2 High, 3–4 Medium,
  5 Low) — tinted negative/caution/positive with signal bars, while the judge comment is open; resolving
  hides it and reopening brings it back. An `error` verdict (no score) is **High**: nobody has checked that
  answer. The 1–5 score stays in the judge's comment and the badge's tooltip. The bars and the
  "Priority:" label are what keep it from reading as a status, whose tints it shares.
- **Filterable from the toolbar.** `FilterBar`'s one dropdown gains a "Filter by LLM attention priority"
  group, first, above assignee and reviewer, offered only for a judged file (`judgeModel` set), each level
  with its live count. The value is `priority:<level>` in `filters.section`, read by `parsePriorityFilter`
  in `AppShell` the same way as the person filters (a real section key wins). **Badge, counts and filter
  all go through `openJudgePriority`**, so a resolved judge comment leaves all three at once.
- **Separate from the reviewer's star rating.** It never fills, gates or feeds `ratings`; "rate before
  edit" is unchanged.
- **`hashDoc` ignores the verdict**, so a judged file whose answers match a project already in the bank
  is a `duplicate` and opens that project, without judge comments if its room predates them.

### Context URLs are read-only

`contextUrls` has **no writer left**. Unanswered questions used to carry a "Context source URL" input
at the bottom of the card, beside the rating, and it was removed from the UI; `updateContextUrl` /
`clearContextUrl` went with it. What remains is the read path, deliberately: the map is still seeded by
`ensureSession`, decoded by `subscribeToSession`, badged in a card's header row when a URL is present,
and written to the CSV's `Context URL` column. That keeps URLs attached before the removal visible and
exported instead of silently vanishing, and keeps the export's column layout stable for anything
consuming it. Do not add a new writer without being asked — removing the input was the request.

### Assignment

**A section is the unit of assignment.** Three independent things can point at a `TeamMember.id`:

- `sessions/<id>/sectionAssignees` — per section, who answers it; self-serve or lead-assigned
- `sessions/<id>/sectionReviewers` — per section, who reviews it; independent of who answers
- `sessions/<id>/projectAssignees` — `{ TeamMember.id: true }`, the project's owners, multi-owner,
  lead-assigned, **no cascade to sections** — but they *gate* who the sections may name (below)

The section pair are single values, **not** fan-out writes to every item in the section.

**Owners are edited from two places, one node.** The dashboard's `TeamMemberMultiSelect` on each card
or row, and the Collab UI header's **Manage Team Members** panel (`ProjectTeamPanel`) for the open
project. Both write `sessions/<id>/projectAssignees` through `setProjectAssignees`, so the two stay in
step live and neither is a cache of the other. **Do not add a third store for this.** Note what the two
Removes mean: unassigning in `ProjectTeamPanel` touches only that project, whereas Remove in the
dashboard's `ManageUsersPanel` deletes the person from the bank and reverts their assignments
everywhere (`revertAssignmentsForMember`).

**A project's owners are the only people its sections may be handed to.** `AppShell`'s
`assignableMembers` memo filters the team bank down to `projectAssignees`, and that — not the bank — is
what the two `TeamMemberSelect`s in `SectionGroup` offer. It is also what `ProjectTeamPanel` lists, so
the header's roster and the pickers it gates cannot disagree. Work flows through the project, not around it:
a section naming somebody who is not on the project at all used to be possible and said nothing about
which of the two was wrong.

Three consequences, each deliberate:

- **An unowned project has nobody to give its sections to.** The list is empty and a hint points at the
  Overview dashboard (`emptyHint` on `TeamMemberSelect`). This is the same shape as the reviewer gate —
  an unstaffed project is closed, not open — and it does mean every project predating this rule is
  unassignable until a lead sets its owners. Falling back to the whole bank would undo the restriction on
  exactly the projects nobody has staffed.
- **`SectionGroup` still receives the full `teamMembers` bank alongside `assignableMembers`**, because
  `approveDisabledReason` has to turn `sectionReviewers[section]` into a name even when that person is no
  longer an owner. Filtering the one prop instead of adding a second would have left that message saying
  "this section's reviewer".
- **Removing an owner does not clear their section assignments**, and `optionsFor` in `SectionGroup`
  unions the offered list with whoever the field currently names. That is not a loophole — it is what
  keeps the rule reversible: `TeamMemberSelect` resolves its trigger label from the list it was given, so
  a dropped owner would otherwise read "Unassigned" while still storing their id, leaving the section
  looking free when it was not, with no way to clear it. Nobody new can be added from outside the owners
  either way.

Like the approval gate, **this is a UI restriction and RTDB rules do not enforce it** — a rule would have
to cross-reference `projectAssignees` from a `sectionAssignees` write, which is expressible, but the
existing gate is unenforced for the same reason and doing one and not the other would be misleading.

There is deliberately **no per-question assignment**. `SessionState` used to carry `assignees` and
`reviewers` keyed by `item.id`, written by a pair of selects inside every `QuestionCard`, and they were
removed: a question could name a different owner than the section it sits in, with nothing to say which
of the two was meant. Do not reintroduce them — a section-level control that wrote to every item would
turn one choice into N writes and fight the section field for the same answer. Session nodes written
before the removal still hold those two maps; nothing reads them, `subscribeToSession` does not decode
them, and `revertAssignmentsForMember` does not clear them, so a departed member's id can linger there
invisibly.

The obsolete item-keyed nodes are left in place, neither read nor migrated, and **the path is deliberately not reused**: an item id and a section key can both be `"3"`, so writing section assignment there would resurrect a question-level assignment onto a section. A room still holding them is what `reportAlgoMismatch` reports on — they predate `sectionAlgoVersion`, so the version check alone cannot see them.

`revertAssignmentsForMember` (`lib/session.ts`) clears all three when a member leaves the bank. It
deliberately does **not** touch `itemStatus`, which holds only `"approved"` and no member id: clearing
it would withdraw sign-offs across every project because one person left. Revoking a departed member's
approvals would need the approver recorded alongside the status.

Note `SectionGroup` used to show the assignee and reviewer of a section's *first item* as if they were
the section's own, as read-only text — so a section could not be assigned at all, and whoever it named
changed whenever question one changed hands. Both are now real `TeamMemberSelect`s over
`sectionAssignees` / `sectionReviewers`. The `assignee:` / `reviewer:` values in `FilterBar`'s person
filter read those same two maps, so filtering by a person selects their whole sections.

`sectionReviewers` is not in `ProjectOverlays`: the dashboard shows owners and progress, and
`MyAssignments` lists sections from `sectionAssignees` alone, so a sixth listener per project would buy
nothing. Adding it is a one-line change to `OVERLAY_KEYS` if the dashboard ever needs it.

`MyAssignments` therefore lists **sections and project ownership only**. It used to also badge each row
with a member's outstanding and approved *questions*; counting the questions inside their sections
instead would need a per-section item count, which is not denormalized into `savedFiles` metadata — and
loading a document to work it out is what the bandwidth rule above forbids.

### The answer editor and answer formatting

**There is one Edit button**, beside Copy in the bottom-right of whichever answer box is editable: the AI
answer before the first edit, the Edited Answer after it (the AI side is read-only once an edit exists).
It is the `editButton` element in `QuestionCard`, shared by both boxes. It replaced a blue "Edit
response" link under unedited answers and an "Edit again" button on edited ones — do not bring back a
second control for the same action.

`components/AnswerEditor.tsx` is the edit box: a formatting toolbar (Bold, Italic, Underline, bulleted
and numbered lists; Ctrl/⌘+B/I/U) over a textarea that **grows to fit its text up to ten lines, then scrolls** (`fit`, `MAX_LINES`, re-run on every
change and on a width change). Formatting is **plain markdown stored in the answer string** —
`**bold**`, `*italic*`, `- ` and `1. ` lines — with `<u>…</u>` for underline, which markdown has no
syntax for. No rich-text model: `editedAnswers` stays a string, so export, `isUnanswered` and the live
session are untouched, and the CSV carries the markers verbatim. The saved answer boxes cap at the same ten lines (`.question-card__answer-scroll`), scrolling inside an inner wrapper so the Copy/Edit/Revert buttons pinned to the box's corner stay put. Every scroller uses the `app-scrollbar` mixin: thin, high-contrast thumb, no track box.

The toolbar edits through `document.execCommand("insertText")` so every click lands on the textarea's
native undo stack; setting the value from React would wipe it. `renderAnswer` / `renderInline` in
`QuestionCard` draw the same syntax, grouping consecutive list lines into real `<ul>`/`<ol>`. Italic's
markers must hug their text, so `5 * 3 * 2` in an AI answer stays literal, and bold's closing `**` may
not be followed by a third star, so `**bold *italic***` nests rather than closing early.

**No regex lookbehind (`(?<=`, `(?<!`) anywhere in client code.** Safari before 16.4 cannot parse one,
and a regex literal is compiled as its module loads — so the failure is not an unformatted answer, it is
the whole app not loading. `INLINE`'s italic used to end in a lookbehind; it now matches the content's
first and last characters as `[^\s*]` instead, which accepts exactly the same strings.

**A numbered list keeps the numbers written in it**, as the CSV does. Blank lines between items of one
list do not end it (AI answers space their items out, and each used to become its own list reading
"1. 1. 1."), and each `<li>` carries its source number as `value`, so a list a paragraph genuinely
interrupts still carries on at 3.

### Live presence and the editor lock

**One editor per question.** When someone has a question's editor open, everyone else with that project
open sees their avatar in the corner of that question's box and the card ringed in Canonical orange —
hovering (or tabbing to) an avatar shows the person's full name in a Vanilla `p-tooltip` — and **cannot
change that answer**: Edit and Revert are disabled, and a muted `p-icon--lock-locked` line names who
is in it. The editor sees their own avatar too, first in their
editor's corner with a "(you)" tooltip, drawn locally from `myPresence` rather than from the snapshot —
and this tab is kept out of `questionEditors`, which is what stops its own lock locking it out. There is
no live text sync: the lock is what stops two drafts of one answer, the second Save silently overwriting
the first.

```
presence/<sessionId>/<encodeKey(questionId)>/<tabId> = { memberId, name, photoURL, ts: serverTimestamp() }
```

**The lock belongs to a tab, not a person.** Each page load gets its own `thisTabId()`. Keyed by
`memberId`, one user's second tab or device saw its own entry, took it for its own lock and walked in —
two drafts of one answer again — and cancelling in either tab deleted the entry the other still needed.
Now `questionEditors` filters out *this tab* only, so your other tab locks you like anyone else would,
and the lock line says "You are editing this answer in another tab or window" rather than naming you to
yourself. Entries from a build that keyed by member have no `memberId` child and are read with the key
as the member; the two shapes still exclude each other.

All of it is in `lib/presence.ts`. Things worth not undoing:

- **The lock is taken in a `runTransaction`** (`claimEditing`) before the editor opens, not by reading
  the live map. Two people clicking Edit in the same moment would each see the other absent; the
  transaction makes the second one abort. Stale entries do not hold the lock and are dropped in passing.
- **It fails open.** If the transaction errors (no deployed rule, say), editing is let through, so an
  undeployed `/presence` rule leaves the app as it was rather than refusing every editor.
- **Presence is the open editor, not focus.** Switching windows mid-draft must not hand the box to
  somebody else, and neither must switching to the dashboard — so publishing is not gated on the view.
  That depends on `STALE_MS` outliving a *background* tab's heartbeat (below), not a visible one's.
- **A claim that never opens an editor is given back.** `onClaimEditing` resolves to a release, or null
  when the lock is someone else's. If the answer was approved or the card unmounted while the claim was
  in flight, `startEdit` releases it (`claimContext`, a ref read only after the await); otherwise nothing
  would ever publish over the claim or tear it down, and it would lock everyone out until it went stale.
- **Each card holds its own lock** through an effect on `editing` in `QuestionCard`
  (`onPublishEditing`, which returns the teardown). An effect rather than the open/close buttons because
  the editor can close with no click — a collaborator's approval, a filter change unmounting the card —
  and a user can have two cards' editors open at once, each needing its own lock.
- **A sibling of `/sessions`, not a child.** `subscribeToSession` listens to the whole room, so a
  heartbeat under it would re-deliver the corpus every 15s, and `ensureSession`'s seed transaction aborts
  on an existing node, so an early presence write would leave a room with no document.
- **Heartbeat 15s, stale after 90s, swept every 5s** (`HEARTBEAT_MS` / `STALE_MS` / `SWEEP_MS`).
  **90s is for background tabs:** Chrome runs the timers of a tab hidden for five minutes once a minute,
  so a draft left open behind another window beats every ~60s. At the old 35s its lock lapsed for part
  of every minute and anyone could claim the question. A tab also beats the moment it becomes visible
  again. `onDisconnect().remove()` still releases a closed tab's lock at once and is re-registered every
  beat, since a dropped connection spends it; the cost of the longer window falls only on a dead network,
  which now holds its lock for up to 90s. A tab the browser *freezes* (no JavaScript at all) still loses
  its lock after 90s — not fixable from a timer.
- **Staleness is judged on server time** (`serverNow()`, via `.info/serverTimeOffset`), because `ts` is a
  server timestamp and client clocks drift.
- **The live map is state behind `samePresence`**, so heartbeats (which change only `ts`) and sweeps
  re-render nothing unless someone arrived or left. Nothing in the inspector tree is memoized.
- **Tooltips open down and inward** (`p-tooltip` from the answer box's bottom-left corner,
  `p-tooltip--btm-right` from the editor's top-right) because `.question-card` and its body clip overflow.
- **The lock blocks approval too.** A question with a live editor cannot be approved; only a lost race
  can still close an editor by approval, and then its draft is discarded — see "Who may approve".
- Like the approval gate, this is a UI restriction; RTDB rules do not enforce it.

### Team bank

`/teamMembers/<sanitizedEmail>` → `{ name, email, photoURL, createdAt }`. Global, not per-project.
`ensureTeamMember` writes an entry on first sign-in (and fills in a missing `photoURL` on a later one,
for an entry an admin added by hand). Adding someone else (`addTeamMember`) and removing anyone
(`removeUserFromTool` in `lib/admins.ts`) are **admin-only** — see Admin power below. `addTeamMember`
lowercases the address before keying it, and the Admin tab checks `findMemberByEmail` first: the key is
case-sensitive and Google reports addresses in lower case, so a hand-typed `Alice.Smith@…` would
otherwise become a second entry the moment Alice signs in, stranding whatever was assigned to the
first. Note that removing
is not a ban: sign-in is open to every `@canonical.com` account, and a removed person who signs in
again is written straight back by `ensureTeamMember`.

Pass `teamMembers` down from `AppShell` rather than subscribing again in a new component.

**`findMemberByEmail(teamMembers, email)` is the one answer to "which member am I".** `AppShell`'s `me`
memo and `OverviewView`'s both call it; they used to carry a copy of the same `find` each. It matches on
email rather than sanitizing the address into a key locally — `sanitizeEmailKey` is private on purpose,
and a second caller would not only duplicate the codec but mint an id for somebody the bank has no
record of. Three things it is careful about, each with a plausible-looking wrong answer:

- **An empty address matches nobody.** `subscribeToTeamMembers` normalizes a missing `email` child to
  `''` and `AuthGate` passes `user.email ?? ""`, so a bare `===` pairs a user with no address to
  whichever record is missing one — and shows them a stranger's assignments.
- **Exact case beats a case-insensitive match.** The bank is keyed by the sanitized address, so
  `Alice@…` and `alice@…` are two keys and two ids, and `ensureTeamMember` writes whatever the provider
  returned. Where both exist, a plain case-insensitive `find` returns whichever RTDB enumerated first
  and assignments against the other id silently vanish.
- Whitespace is trimmed on both sides.

**`MyAssignments` distinguishes three states, not two.** A null `me` means either "the bank has not
arrived" or "you are genuinely not in it", and they need different words — `identityPending` (`!me &&
userEmail && teamMembers.length === 0`) separates them, and an empty bank is the former because
`ensureTeamMember` writes an entry on first sign-in. Likewise `overlaysPending` gates the "nothing is
assigned to you" line, because a project waiting on its overlays is indistinguishable from one nobody
is assigned to: saying "nothing" early is not a slower right answer, it is the wrong one. The list also
names the person it belongs to, so a wrong identity is visible rather than plausible.

### Admin power

`/admins/<TeamMember.id>` → `{ grantedAt, grantedBy, grantedByEmail }`, subscribed once in `AppShell`
(`admins`, `null` until the first snapshot) and reduced to `isAdmin = Boolean(me && admins?.[me.id])`,
which is passed to every view holding a gated control. Like `myMemberId`, it is false until both the
bank and the map have arrived, so gated controls start disabled and enable a moment later.

**Admin-only:** removing a project (the Projects dropdown's Remove, Export's *Export and remove*, the
Admin tab), adding people to the tool, removing people from it (Manage Users and the Admin tab), and
granting or revoking admin. A non-admin still sees every one of those controls, **disabled, with
`ADMIN_ONLY_HINT` as its `title`** — the same disabled-plus-title convention as the approve button.
Not gated, deliberately: `ProjectTeamPanel`'s Remove (it unassigns from one project, nothing is
deleted) and the snap handoff's *Discard batch* (the uploader backing out of their own upload).

**Unlike the approve and owner gates, this one is enforced in `database.rules.json`.** A rule can
rebuild the caller's bank key from `auth.token.email` with chained `.replace()`s mirroring
`sanitizeEmailKey`, and look it up under `/admins`. So: `/admins/$memberId` is writable only by an
admin; `/teamMembers/$memberId` only by its owner or an admin; and a `/savedFiles/$fileId` or
`/savedFileData/$fileId` *deletion* only by an admin or the record's `uploadedByEmail` (which is what
keeps Discard batch working for a non-admin). For a non-admin, a write that leaves a `/savedFiles`
record in place must also leave its `uploadedByEmail` as it was — otherwise "uploader" is something
anyone could become one write before deleting. Every app writer keeps the field (`updateExistingDoc`
copies the record, the migration writes per field).

**Removal can't be done by overwriting, either.** Refusing deletes alone left a back door: a non-admin
could write junk over `savedFileData/<id>` (destroying the document) or empty a `savedFiles` record
down to its `uploadedByEmail` (so `listProjectMetas` skips it as too partial) — the project gone for
everyone, without a delete. Two rules close it:

- **`savedFileData/$fileId` is write-once for non-admins.** They may create a document where none
  exists, and delete one only as the uploader (or when its record is already gone); never overwrite.
  No app path overwrites a document — `saveFile` and `migrateInlineData` only write where it is absent
  — so **if you add a writer that edits a stored document, it will be refused for non-admins**.
- **A `savedFiles` record must stay drawable** (`.validate`, for admins too): a non-empty string
  `filename` and a numeric `uploadedAt`, the two fields `listProjectMetas` requires. Deletes are not
  validated.

Still not covered, deliberately: a non-admin can change a record's other fields (rename it, change its
due date or counts). That is visible vandalism rather than a disappearance, and closing it would need a
rule per field for every legitimate writer. **If
`sanitizeEmailKey` ever changes, the rules' replace chain has to change with it**, or nobody's key
matches and every admin check fails.

**There is no in-app bootstrap.** Only admins can write `/admins`, and only admins can see the Admin
tab, so if `/admins` is ever empty it has to be seeded from the Firebase CLI, which bypasses the rules
(`firebase database:set /admins/<TeamMember.id> …`). The first admin was seeded that way. The Admin tab
refuses to let the last admin revoke themselves, and neither it nor the dashboard's Manage Users lets
anyone remove themselves, so this should only be needed after a manual edit in the console. "Last"
counts grants held by people in the bank, not every key under `/admins`, so a stray grant matching
nobody cannot stand in for a real admin.

`removeUserFromTool` deletes the bank entry and the admin grant in one multi-path `update`, then runs
`revertAssignmentsForMember`. The grant has to go too: it is keyed by the same id, which
`ensureTeamMember` restores on the person's next sign-in, so a leftover grant would hand a removed
person their admin power back on arrival. It throws only if that removal is refused; the assignment
scan can fail separately after it has landed, and comes back as `assignmentsCleared: false` so the
dialog says "removed, but not from every section" rather than the untrue "not removed".

**The Admin tab (`AdminView`) is for admins only.** The sidebar entry is rendered only while `isAdmin`,
and `AppShell` renders `AdminView` only while `isAdmin` too — admin power arrives live and can be
revoked with the tab open, so the page is replaced by a "no longer have admin access" notice rather
than left showing controls the rules would now refuse. Nothing inside `AdminView` is gated on admin
power for that reason; only admins acting on themselves are. Its permissions table (`PERMISSIONS`) is **descriptive, not configuration** — each
admin-only row is a gated control plus a rule, so changing one without the others makes it wrong. The
two confirmations it shares with older surfaces are their own components, so both say and do the same
thing: `RemoveUserDialog` (with Manage Users) and `RemoveProjectDialog` (with the Projects dropdown,
including its Export-and-remove sequence).

`lib/session.ts` also exports `revertAssignmentsForMember(memberId)`, which scans every room under
`/sessions` and clears any `sectionAssignees`/`sectionReviewers` entry pointing at the removed member,
reverting those sections to "Unassigned". Called whenever a member leaves the team bank, so a removed
person's name cannot go on being the reviewer who has to approve a section.

### Sectioning

`lib/sectioning.ts:resolveSections` decides what a section is, in three tiers:

1. an explicit per-item `section` label
2. hierarchical ids — the delimiter is chosen from `. - _ : / space`, requiring the delimiter to appear
   in **every** id and then preferring the fewest buckets
3. TextTiling-style contiguous topic inference, for files with no section signal at all (flat ids like
   `1..56`)

Inference is sequential rather than clustered so it is deterministic: collaborators in one live session
must derive byte-identical sections from the same file. Every section is capped at `SECTION_CAP` (10)
questions, **softly** — a trailing part below 5 folds back into the one before it, so 34 becomes
10/10/14.

Resolve the map **once per file, memoised on `data`** — never over a filtered subset. Boundaries derived
from a filtered list would move as the user types, visibly rearranging sections and appearing to move
people's assignments. `groupBySection` and `sectionKeyOf` only ever look the map up.

Section keys are the primary key for assignment, and for inferred sections and split parts
(`inferred:2`, `3~2`) they are outputs of this file. **Bump `SECTION_ALGO_VERSION` whenever a change
there can re-key a section**, including any change to `SECTION_CAP`. The stamp is written into the room
at seed and compared on load; a mismatch cannot be repaired, but `reportAlgoMismatch` says so out loud
rather than letting the file read as though nobody was ever assigned — and it also fires for a room
still holding the obsolete item-keyed `assignees`/`reviewers`, which carries no stamp at all.

### Export and the archive

`lib/csv.ts` owns CSV building and downloading (`buildCsv`, `csvFilenameFor`, `downloadCsv`), shared by
`ExportButton` and by the dashboard's completed list so a re-download matches the original byte for
byte. Columns: `Question, Original Answer, Edited Answer, Context URL, Rating`; filename is the source
JSON name with `-export.csv`. `Context URL` is kept even though nothing can fill it any more — see
"Context URLs are read-only" above.

**The header's Export offers Excel (default) or CSV** (`ExportFormat`, passed to `exportProject`). The
Excel file is the **client deliverable**, built by `lib/xlsx.ts:buildClientXlsx`: question ID, question
and final response (`editedAnswers[id]`, else the AI answer, else blank — the model's "does not contain"
refusal is never sent to a customer), grouped under the producer's own section labels when every item
has one (`explicitLabel`, *not* `resolveSections`, whose 10-question parts and inferred topics are the
app's working units). Nothing internal goes in it: no judge, ratings, approvals or comments. Column
widths and row heights are computed from the content, so new columns are an `ExportColumn` entry, not
new layout code. Answer markdown becomes Excel rich text. **ExcelJS (~1 MB) is loaded by dynamic import
inside `buildClientXlsx`** — keep it that way, or it lands in every page load. That makes building the
workbook async, so **`ExportButton` builds it while the dialog is open (`buildExportXlsx`) and
`exportProject` stays synchronous**: the download must happen inside the click, or a browser can drop
it while `downloadBlob` still reports it initiated — and export-and-remove would then remove a project
whose file never arrived. Do not move the build back behind the click. `RemoveProjectDialog`'s Export-and-remove
follows the same rule: it fetches the document and overlays when the dialog opens, not on the click. The completed list's re-download and the Projects dropdown's export-and-remove
stay CSV.

`downloadCsv` returns whether the download was *initiated* — a browser gives no completion callback —
and that is what gates the removal step of Export-and-remove.

On **both** export paths `runExport` also archives the project and stamps the `savedFiles` record.
Neither is awaited and neither blocks the export: the CSV is already on its way to disk.

`/archivedProjects` is split in two on purpose:

```
archivedProjects/index/<pushId>    -> filename, exportedBy, exportedByEmail, exportedAt,
                                      itemCount, sourceSessionId
archivedProjects/payloads/<pushId> -> data, editedAnswers
```

RTDB returns a whole subtree for any path you read, so nesting alone saves nothing — only reading a
*different path* does. Held flat, listing completed projects would transfer every archived document,
and unlike `savedFiles` the archive is never pruned. Split, the list reads `index` and stays small
forever; a document is fetched (`getArchivedPayload`) only when someone asks to re-download it. Both
halves are written in one multi-path `update`, so an entry cannot be listed without its payload.

**The completed list holds one row per project, never per filename.** An entry is keyed by its
project, so a re-export overwrites it in place. Filenames are **not** an identity: `saveFile` checks
names against live projects only, so once a project is exported and removed an unrelated one can take
its name. An earlier build matched on filename — reusing the newest same-named entry and deleting the
rest — which let one project's export overwrite another's archived document and inherit its deal
outcome, and hid every older same-named deal from the list. Do not bring it back.

That build can have left an entry keyed by an *old* project id whose `sourceSessionId` names the new
one, so `archiveProject` finds its entry by project (`entriesForProject`: key **or**
`sourceSessionId`), keeps the newest, and deletes any other entry for the same project in the same
atomic `update`, carrying over a deal outcome if the kept one has none. "Has one" means the
`dealStatus` child exists at all: an explicit Submitted is a report. `listArchivedProjects` collapses
by `sourceSessionId` on read the same way. A re-upload of the same file after export-and-remove is a
new project and gets its own row — nothing reliably says two same-named entries are one deal.

The completed list enumerates the archive, **not `/sessions`** — `/sessions` keeps a node per document
ever opened and never sheds one, so listing it would show every abandoned project as finished.

**Each entry carries a reported deal outcome: `dealStatus: "submitted" | "won" | "lost" | "no-decision" |
"no-bid"`**, labelled Submitted, Closed-Won, Closed-Lost, Closed-No-Decision and Closed-No-Bid, written by
the `<select>` on its row through `setDealStatus`. A missing child reads as `"submitted"` — an exported
RFX nobody has closed is submitted — so there is nothing to migrate and no entry without a status.
`toDealStatus` also folds an *unrecognised* value to submitted rather than trusting it into the type,
which is what absorbs the earlier build's `"pending"`; `"won"`/`"lost"` kept their stored values for the
same reason.

**`archiveProject` writes the index entry one field per path, and that is load-bearing.** An `update`
whose value is a whole object replaces that child, and because an entry is keyed by project, a
re-export overwrites the entry already there — which would silently discard `dealStatus`, a field that
function knows nothing about. Per-field paths merge, so a reported outcome survives a re-export.
`payloads/<id>` stays a whole-object write (it *is* the document, and a fresh export replaces it by
design), and both halves are still one atomic `update`.

`setDealStatus` uses a plain `update`, which creates the node when absent, so `listArchivedProjects`
filters entries with no `filename` or no `exportedAt` — the same guard `listProjectMetas` has, against
the same ghost. The archive is never pruned by the app, so this can only bite if an entry is deleted in
the console mid-click.

The dashboard patches `archived` locally and **reverts on failure**, unlike the session writes in
`AppShell` which leave the change on screen behind a toast. Those are edits a reader can see for
themselves in the document; a deal status is a single word whose only evidence is the control, and left
showing "Won" after a failed write it would be indistinguishable from a saved "Won".

The section's **one filter spans two axes** — Record status (Open for revision / Archived — export only)
and Deal outcome — separated by `<optgroup>`s. It is "Record status" rather than "Status" because the
dashboard above already has a Status filter over *active* projects, and two controls on one screen
labelled the same thing filtering different populations is worse than a longer word. Record status reads
`liveProjectIds`, never the entry: whether
a finished project can be reopened depends on whether its `savedFiles` record still exists, which
export-and-remove decides *after* the entry is written, so nothing on the entry could know.

`.completed-row` is a **grid with fixed tracks**, not a flex row, for the same reason and by the same
rule as `.project-list__row`: flex sized every cell from its own content, so the columns started at a
different x on each line and long dates and names sat clipped inside an 8rem box. Widths are
`--completed-col-*` custom properties on `.completed-list`, each sized to hold its widest realistic
content whole — so a value that does not fit means a track to widen, not something to ellipsize.
**`--completed-col-name` is the only elastic track**; a second `1fr` would split the slack and take the
alignment with it. The exporter column appears only above `85rem`, and the template gains its track in
the same media query that stops hiding the cell — doing one without the other leaves an empty column or
overflows the row. Below `60rem` the row wraps, as the project list's does.

The status `<select>` is typed `select.completed-row__status` (0,1,1), not on the class alone: every
metric it sets is one Vanilla already sets on a bare `select` (0,1,0), and the background is restated at
`select:hover` (0,1,1), which a single class would lose to on hover. Only `background-color` is
touched, never `background` — the chevron is a `background-image` on the same element and the shorthand
would take it with it. The three tints are the app's own `positive` / `negative` / `caution` (won, lost,
submitted; no-decision and no-bid stay untinted), so a colour means the same thing here as on a
question card; `information` (blue) is deliberately unused, as
it reads "in progress" and a finished project's deal is not.

### Static export constraint

`next.config.js` sets `output: 'export'`. No API routes, no server components, no server actions, no
dynamic routes — all aggregation happens in the browser, and new screens are client views inside
`AppShell`, not routes. Navigation is `history.replaceState` on query params (`syncDocParam`).

### Component tree

```
page.tsx
└── AuthGate — Firebase auth state listener
    ├── LoginScreen
    └── AppShell (document state, view switching)
        ├── Sidebar — Overview / Collaborative UI / RFP Database / Admin (admins only), dark mode, user, sign out
        ├── Header — hidden on Overview and Admin
        │   ├── ProjectTeamPanel — "Manage Team Members": the open project's roster, add/remove,
        │   │                      writes sessions/<id>/projectAssignees (NOT the global bank)
        │   ├── FileLoader — upload or pick a saved project; remove (admin-only, RemoveProjectDialog)
        │   ├── ShareButton — copies the ?doc= link
        │   ├── ExportButton — Excel (client-ready, lib/xlsx.ts) or CSV; archive; optional export-and-remove (admin-only)
        ├── OverviewView — the dashboard (own state; metadata + overlay subscriptions)
        │   ├── ManageUsersPanel — "Manage Users": the global team bank. Remove is admin-only and
        │   │                       runs RemoveUserDialog → removeUserFromTool
        │   ├── ModeToggle ×1 — All projects / My assignments (underline tabs, brand bar)
        │   ├── ProjectSummaryStrip — totals, in progress, approved, overdue, average rating, archived; one row
        │   ├── [sort / owner / status controls, Cards/List ModeToggle, bulk-assign bar]
        │   ├── ProjectCard (per active project, in a responsive grid — "cards" view)
        │   │   ├── ProgressWheel — three hoverable bands, custom SVG
        │   │   ├── DueDateField — inline date editing
        │   │   └── TeamMemberMultiSelect — project owners
        │   ├── ProjectListRow (per active project, one line each — "list" view)
        │   │   ├── [ApprovedBar] — local to the file; one metric, not three
        │   │   └── TeamMemberMultiSelect — project owners
        │   ├── CompletedProjectsList — archive rows; reopen or regenerate CSV
        │   └── MyAssignments — the signed-in user's sections + owned projects
        ├── FilterBar — status toggle, section/person/LLM-priority dropdown, search
        ├── SectionGroup (per section)
        │   ├── TeamMemberSelect ×2 — section assignee + reviewer, offered from the project's owners
        │   │                          (sectionAssignees / sectionReviewers)
        │   ├── [collapse toggle] — hides this section's cards; per doc, via lib/expansion.ts
        │   └── QuestionCard (per item) — no assignment controls; see Assignment
        │       ├── CopyButton, StarRating, AnswerEditor
        │       ├── CommentThread — per-question comments; resolve / reopen / delete;
        │       │                   seeded with the LLM judge's verdict (lib/judge.ts)
        │       ├── [priority badge] — Priority: High/Medium/Low from the judge; shown while the judge comment is open
        │       ├── [expansion] — owned by AppShell (expandedIds), remembered per doc
        │       └── [Approve / Withdraw approval] — the only writer of itemStatus
        ├── RfpDatabaseView — unrelated RFP search over /rfpDatabase
        └── AdminView — users (add, make/revoke admin, remove), projects (remove), permissions table;
                        admins only — the sidebar hides the tab from everyone else
```

### Vanilla Framework & dark mode

This project uses **Vanilla Framework v4.51.0** (migrated from Tailwind). The stylesheet entry point is `app/globals.scss`:

```scss
@use "vanilla-framework";
@include vanilla-framework.vanilla;
```

Dark mode uses Vanilla's `is-dark` class on `<html>` (toggled via `useEffect` in `AppShell.tsx`), not Tailwind's `dark:` variants. All components use Vanilla Framework utility/pattern classes plus custom classes in `globals.scss` — no CSS modules, styled-components, or Tailwind.

#### Vanilla Framework rules — read before touching CSS

**1. Verify class names before use.**
Always grep `node_modules/vanilla-framework/scss/` before using any `p-*` or `u-*` class. Do not guess — many classes look plausible but don't exist or behave differently than expected.

**2. Specificity conflicts are the #1 source of "my change does nothing" bugs.**
Vanilla's component selectors often use two classes (e.g. `.p-navigation__tagged-logo .p-navigation__logo-title`, specificity 0,2,0). A single custom class (e.g. `.app-logo-title`, specificity 0,1,0) loses regardless of source order. Fix pattern: **remove the conflicting Vanilla class from the element** so only your custom class applies, rather than trying to out-specify Vanilla.

**3. SVG sizing: always set width AND height equally.**
SVGs with a square `viewBox` use `preserveAspectRatio="xMidYMid meet"` by default. The icon content is constrained by the *smaller* dimension. Setting only `height` has no visible effect — the icon draws at the size of `width`. Always change both dimensions together.

**4. `.p-navigation` layout internals.**
- `.p-navigation` is `display: flex; flex-direction: column` (row at the navigation breakpoint), `position: relative` — it is the containing block for absolutely-positioned children.
- `.p-navigation__row` extends `%fixed-width-container` (`max-width: 80rem`, `margin: auto`) and `%vf-reset-horizontal-padding` (padding reset to 0). On screens wider than 80rem the row is centered.
- `%navigation-link` (extended by `.p-navigation__link`) sets `position: relative; overflow: hidden; width: 100%` — this will clip or missize any child you expect to flow normally. Override with `position: static; overflow: visible; width: auto` on a custom class applied to the same element.
- `.p-navigation.is-sticky` adds `position: sticky; top: 0` — sticky also establishes a containing block for absolutely-positioned descendants.

**5. Use `visibility: hidden` (not `display: none`) to hide placeholder elements.**
`visibility: hidden` keeps the element in layout so the row height/width stays stable whether or not a file is loaded. The `.header-meta__hidden` utility class does this.

**6. Every scroller uses the app's scrollbar — never the platform default.**
Any element with `overflow: auto`/`scroll` (either axis) takes `@include app-scrollbar;` from the top of
`globals.scss`: a thin bar, a high-contrast thumb (dark in the light theme, light in the dark one) and a
**transparent track** — no white or solid track box behind it. On a surface that is dark in both themes
(the sidebar) use `@include app-scrollbar-on-dark;` instead. Do not restate the two `scrollbar-*`
properties inline; a scroller added without the mixin shows the boxed default, which is the thing this
rule exists to prevent.

**7. Buttons used as list rows need `justify-content: flex-start`.**
Vanilla's button base sets `justify-content: center`, so a custom class that makes a `button` a flex row
(a picker option, a project row) centres its contents: long labels fill the row and look fine, short ones
drift to the middle, and the column stops lining up. Set it explicitly on the row class
(`.file-loader__saved-file`, `.team-member-select__option`). Rule 8 below covers the rest of a dropdown. The empty "Assign" trigger on a project card
is centred **on purpose**, to sit over "Set date" — leave that one.

**8. Every dropdown follows the dropdown rule — no native `<select>`, ever.**
A native select's open list is drawn by the browser: as wide as its longest option, as tall as the
browser likes, with the platform scrollbar — none of which the page can style. So:

- **Single-choice dropdowns use `components/Dropdown.tsx`.** Its trigger `@extend`s `select` in the
  stylesheet, so it draws exactly as a Vanilla select (and picks up any context rule written for one);
  give it a **fixed width**, because a button sizes to the chosen option, not the longest. Groups replace
  `<optgroup>`; `selectedLabel` lets the closed box say more than the option. Keyboard: arrows,
  Home/End, Enter/Space, Escape, Tab, type-ahead. A value that matches no option shows `placeholder`, else the first
  option's label, as a native select did — never a blank box. Do not wrap it in a `<label>` — a label forwards clicks
  on the options to the trigger and reopens it; use a `<div>` and `ariaLabel`.
- **Every dropdown list takes `@include dropdown-list;`** (top of `globals.scss`): capped at
  `$dropdown-max-height` (20rem), the `app-scrollbar` thumb, `scrollbar-gutter: stable` so the bar fills a
  reserved slot instead of shifting the options, and contained overscroll. A panel with two lists gives
  each a share (`dropdown-list($dropdown-max-height * 0.5)`, as Manage Team Members does) so the panel
  as a whole never passes the cap. The cap lives on the list, not the panel.
- **The list is as wide as its trigger** (never under 12rem) and long labels ellipse with the full text
  on hover, rather than the list widening. `TeamMemberSelect` (section assignee/reviewer) matches the
  bordered `.section-header__block` slot it sits in, exactly, left edges aligned. `TeamMemberMultiSelect`
  is the one exception and keeps its 16rem: its compact trigger on a card is narrower than a usable list.
- **Opening a dropdown must not move the page.** Two things moved it, both fixed and both easy to bring
  back. The trigger must carry `margin: 0`: Vanilla gives a `button` a 1rem right margin unless it is the
  last child, and opening appends the panel after the trigger — so the trigger gained 16px on open and
  the filter bar's search box lost it. And `lockPageScroll` (`overflow: hidden` on the root, used by every
  dropdown and modal) hides the page scrollbar; it measures the width that gained and pads it back.
  `scrollbar-gutter: stable` on the root is no substitute — Chrome drops the gutter under `overflow:
  hidden`.

Where it is applied today: `Dropdown` in the filter bar, the dashboard's Sort by / Owner / Status, the
completed list's Show filter and per-row deal status, and the RFP date filter; `dropdown-list` on those
plus `TeamMemberSelect`, `TeamMemberMultiSelect`, Projects (`FileLoader`), Manage Users and Manage Team
Members (`ProjectTeamPanel`).

#### Custom component patterns

**Square badges (`.section-header__block`)** — the canonical non-pill badge style:
```scss
.section-header__block {
  display: inline-flex; align-items: center;
  height: 1.625rem; padding: 0 0.5rem;
  border: 1px solid var(--vf-color-border-high-contrast);
  font-size: 0.875rem; white-space: nowrap;

  &--positive    { background: var(--vf-color-background-positive-default);    border-color: var(--vf-color-border-positive); }
  &--negative    { background: var(--vf-color-background-negative-default);    border-color: var(--vf-color-border-negative); }
  &--caution     { background: var(--vf-color-background-caution-default);     border-color: var(--vf-color-border-caution); }
  &--information { background: var(--vf-color-background-information-default); border-color: var(--vf-color-border-information); }
}
```
Use `--positive` (green) for approved/success, `--information` (blue) for ready/in-progress, `--negative` (red) for unanswered/error, `--caution` (amber) for edited/warning. The state colours outline the question cards (`.question-card--approved` / `--ready` / `--unanswered`), so a card and its section badges always read as the same colour. **There is no edited card hue**: an edited answer is `ready`, so its card is blue like any other answered question, and the amber Edited badge in its header is the only thing that marks the edit. The state's tint fills **only the clickable header** (`--question-card-fill`, painted by `.question-card__header` alone) — a collapsed card is filled edge to edge, an open one only above its answer. Tinting the whole card was too much colour on a page of them.

**Hiding a collapsed panel.** Use `display: none` (`.section-cards.is-collapsed`), or `visibility: hidden` where an animation has to play out first (`.question-card__body.is-collapsed`, which delays the `visibility` flip by the length of the collapse). Never `max-height: 0` alone — the contents stay in the tab order and the accessibility tree, which is how the Approve button became reachable on a card nobody could see.

**Square buttons** — Vanilla buttons are rounded by default. To make them square like the "Load JSON file" button:
```scss
.file-loader__button {
  border-radius: 0;
  border-color: var(--vf-color-border-high-contrast);
}
```

## Environment variables

Required `NEXT_PUBLIC_FIREBASE_*` vars (see `.env.local.example`):
- `NEXT_PUBLIC_FIREBASE_API_KEY`
- `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`
- `NEXT_PUBLIC_FIREBASE_DATABASE_URL`
- `NEXT_PUBLIC_FIREBASE_PROJECT_ID`
- `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET`
- `NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID`
- `NEXT_PUBLIC_FIREBASE_APP_ID`

## Deployment

Deployed to Firebase Hosting (`firebase.json`, `.firebaserc`). Also has a Vercel project config (`.vercel/`).

`database.rules.json` defines RTDB access rules for `/sessions`, `/teamMembers`, `/savedFiles`,
`/savedFileData`, `/rfpDatabase`, `/archivedProjects`, `/admins` and `/presence` — all restricted to
authenticated `@canonical.com` users, with the admin-only writes described under Admin power — and
`firebase.json` points the `database` deploy target at it. `firebase deploy --only database --dry-run`
checks the rules compile without deploying them.

**Rule changes are not live until deployed.** Run `firebase deploy --only database`, which requires
access to the `canonical-req-8605` Firebase project.

All four of the nodes below are deployed as of 2026-10-27 (`/presence` last). What each did while its
rule was missing is kept because it is what a missing rule looks like, should one ever be dropped — and
`/presence` is the one to suspect first, since its failure is silent: the lock simply never engaged,
and that is how it went unnoticed. To compare the live rules with `database.rules.json`, read
`<databaseURL>/.settings/rules.json` with the CLI's access token.

**A rules deploy replaces the whole rule set**, so deploy only from a `database.rules.json` that holds
every rule that is live. `/presence` went live on 2026-10-26, and the `/admins` deploy the same day was
made from a branch that did not yet have it, which dropped it again until 2026-10-27 — the lock failing
open, silently, in between. Read the live rules before deploying from anything but `master`.

- `/savedFileData` — **deploy before shipping this build.** Documents live here, so without the rule
  every upload is rejected outright (the multi-path write is atomic, so nothing is half-saved and the
  loader reports it), and opening an already-migrated project finds no document.
- `/archivedProjects` — archive writes are rejected, so exports download their CSV but the completed
  list stays empty and says so.
- `/admins` — the read is refused, so nobody is an admin: every admin-only control stays disabled and
  the Admin tab is hidden from everyone (the refusal is logged to the console). Deploy the rules and
  this build together: the old rules let anyone remove anything, and the new UI alone would only *look*
  locked.
- `/presence` — every presence write and read is rejected, silently: nobody ever shows as editing, and
  the editor lock fails open, so simultaneous editing is possible again until the rule is live.
