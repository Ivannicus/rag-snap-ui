"use client";

import { useEffect, useState } from "react";
import { removeSavedFile } from "@/lib/savedFiles";
import { buildExportXlsx, exportFilenameFor, exportProject, type ExportFormat } from "@/lib/export";
import ModeToggle from "./ModeToggle";
import { ADMIN_ONLY_HINT } from "@/lib/admins";
import type { ParsedQAFile } from "@/lib/types";

interface Props {
  data: ParsedQAFile;
  editedAnswers: Record<string, string>;
  ratings: Record<string, number>;
  contextUrls: Record<string, string>;
  /** Answered but not signed off. The export reads as a finished document, so these get a warning. */
  readyCount: number;
  /** No answer text at all. Also unapproved, and rather more so. */
  unansweredCount: number;
  sourceFilename: string | null;
  /** Saved-file id. Null when the doc did not come from the shared bank, so there is nothing to remove. */
  docId: string | null;
  onError: (title: string, message: string) => void;
  /** Called after the doc is removed from the shared bank, so the view can close it. */
  onDocRemoved: (docId: string) => void;
  /** Called once an export has been archived, so the dashboard can re-read its lists. */
  onExported: () => void;
  /**
   * Export and remove takes the project out of the shared list, so it is admin-only. Plain Export is
   * open to everyone.
   */
  isAdmin: boolean;
}

/**
 * "closed" is the resting state; the rest are the steps of the export flow.
 *
 * "warn-unapproved" sits in front of "choose" and only appears when something is still unapproved.
 * The export carries no approval column — it is written on the assumption that what it contains has
 * been signed off — so exporting early is the one mistake the format itself cannot record.
 */
type Stage = "closed" | "warn-unapproved" | "choose" | "confirm-remove";

/** An Excel file built for one set of inputs. `blob` is null when the build failed. */
interface BuiltXlsx {
  data: ParsedQAFile;
  editedAnswers: Record<string, string>;
  sourceFilename: string | null;
  blob: Blob | null;
}

export default function ExportButton({
  data,
  editedAnswers,
  ratings,
  contextUrls,
  readyCount,
  unansweredCount,
  sourceFilename,
  docId,
  onError,
  onDocRemoved,
  onExported,
  isAdmin,
}: Props) {
  const [exported, setExported] = useState(false);
  const [stage, setStage] = useState<Stage>("closed");
  const [removing, setRemoving] = useState(false);
  /** Excel by default: it is the formatted, client-ready file. CSV stays for feeding other tools. */
  const [format, setFormat] = useState<ExportFormat>("xlsx");
  /**
   * The Excel file is built while the dialog is open, not on the click, so the click can hand it to the
   * browser at once — see `exportProject` for why the download must not wait on the build. It is
   * rebuilt whenever what it was built from changes (a collaborator's edit landing while the dialog is
   * open), and only a file built from what is on screen now is used: `currentXlsx` is null otherwise,
   * and the buttons wait on it.
   */
  const [builtXlsx, setBuiltXlsx] = useState<BuiltXlsx | null>(null);
  const currentXlsx =
    builtXlsx &&
    builtXlsx.data === data &&
    builtXlsx.editedAnswers === editedAnswers &&
    builtXlsx.sourceFilename === sourceFilename
      ? builtXlsx
      : null;
  /** True while the file is being built — the workbook takes a moment, and the buttons wait on it. */
  const preparing = stage === "choose" && format === "xlsx" && currentXlsx === null;

  useEffect(() => {
    if (stage !== "choose" || format !== "xlsx") return;
    let cancelled = false;
    buildExportXlsx({ data, editedAnswers, sourceFilename })
      .then(
        (blob) => blob,
        () => null
      )
      .then((blob) => {
        if (!cancelled) setBuiltXlsx({ data, editedAnswers, sourceFilename, blob });
      });
    return () => {
      cancelled = true;
    };
  }, [stage, format, data, editedAnswers, sourceFilename]);

  const editCount = Object.keys(editedAnswers).length;
  const ratingCount = Object.keys(ratings).length;
  const unapprovedCount = readyCount + unansweredCount;

  const downloadName = exportFilenameFor(format, sourceFilename);

  /**
   * Download the export and record it, through the shared `exportProject`.
   *
   * Returns whether the download was *initiated* — see `downloadCsv` for why that is the strongest
   * available signal. It is what gates the removal step, so nothing is removed until the file is on
   * its way to disk.
   *
   * The archive write is the one piece of the bookkeeping worth surfacing: it is the difference
   * between being able to re-download this project from the completed list later and not.
   */
  function runExport(): boolean {
    let result;
    try {
      result = exportProject({
        format,
        data,
        editedAnswers,
        ratings,
        contextUrls,
        sourceFilename,
        docId,
        xlsx: currentXlsx?.blob,
      });
    } catch {
      return false;
    }
    const { downloaded, archived } = result;
    if (!downloaded) return false;

    archived
      ?.then(() => onExported())
      .catch(() =>
        onError(
          "Export archived incompletely",
          "The export downloaded, but this project could not be added to the completed list. It will not be possible to re-download the results from here later, so keep the file you just saved."
        )
      );

    return true;
  }

  function flashExported() {
    setExported(true);
    setTimeout(() => setExported(false), 2500);
  }

  function reportExportFailure() {
    onError(
      "Export failed",
      "The export file could not be created, so nothing was downloaded. Nothing has been removed, your results are untouched."
    );
  }

  function handleExportOnly() {
    if (!runExport()) {
      setStage("closed");
      reportExportFailure();
      return;
    }
    flashExported();
    setStage("closed");
  }

  function handleExportAndRemove() {
    // Export first. The doc is only ever removed after this succeeds.
    if (!runExport()) {
      setStage("closed");
      reportExportFailure();
      return;
    }
    flashExported();
    setStage("confirm-remove");
  }

  async function confirmRemove() {
    if (!docId) return;
    setRemoving(true);
    try {
      await removeSavedFile(docId);
      setStage("closed");
      // Only after the removal succeeds. A failed delete leaves the doc open.
      onDocRemoved(docId);
    } catch {
      setStage("closed");
      onError(
        "Could not remove the doc",
        "The export downloaded, but removing this doc from the shared list did not go through. It is still there, so you can try again."
      );
    } finally {
      setRemoving(false);
    }
  }

  return (
    <>
      <button
        onClick={() => setStage(unapprovedCount > 0 ? "warn-unapproved" : "choose")}
        className={`u-no-margin--bottom ${exported ? "p-button--positive" : "p-button--brand"}`}
      >
        {exported ? (
          <>
            <i className="p-icon--success"></i> Exported!
          </>
        ) : (
          <>
            <i className="p-icon--export"></i> Export
          </>
        )}
      </button>

      {stage === "warn-unapproved" && (
        <div
          className="p-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="export-unapproved-title"
        >
          <div className="p-modal__dialog">
            <header className="p-modal__header">
              <h2 className="p-modal__title" id="export-unapproved-title">
                {unapprovedCount} question{unapprovedCount !== 1 ? "s" : ""} not approved yet
              </h2>
            </header>
            <div className="remove-member-modal__body">
              <i className="p-icon--warning p-icon--large"></i>
              <div>
                <p className="u-no-margin--bottom">
                  <strong>
                    {data.items.length - unapprovedCount} of {data.items.length} approved
                  </strong>
                </p>
                <p className="u-text--muted p-text--small u-no-margin--bottom">
                  {[
                    readyCount > 0 && `${readyCount} awaiting approval`,
                    unansweredCount > 0 && `${unansweredCount} unanswered`,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                </p>
              </div>
            </div>
            <p>
              The export does not record approval, so anyone reading it will take every row as signed
              off. Approve the outstanding questions first, or export anyway if you know that is what
              you want.
            </p>
            <footer className="p-modal__footer">
              <button
                className="p-button--base u-no-margin--bottom"
                onClick={() => setStage("closed")}
              >
                Cancel
              </button>
              <button
                className="p-button--negative u-no-margin--bottom"
                onClick={() => setStage("choose")}
              >
                Export anyway
              </button>
            </footer>
          </div>
        </div>
      )}

      {stage === "choose" && (
        <div className="p-modal" role="dialog" aria-modal="true" aria-labelledby="export-doc-title">
          <div className="p-modal__dialog">
            <header className="p-modal__header">
              <h2 className="p-modal__title" id="export-doc-title">Export results?</h2>
            </header>
            <div className="remove-member-modal__body">
              <i className="p-icon--export p-icon--large"></i>
              <div>
                <p className="u-no-margin--bottom"><strong>{downloadName}</strong></p>
                <p className="u-text--muted p-text--small u-no-margin--bottom">
                  {data.items.length} question{data.items.length !== 1 ? "s" : ""}
                  {editCount > 0 && `, ${editCount} edited`}
                  {ratingCount > 0 && `, ${ratingCount} rated`}
                </p>
              </div>
            </div>
            <ModeToggle
              options={[
                { value: "xlsx", label: "Excel (formatted)" },
                { value: "csv", label: "CSV (plain)" },
              ]}
              value={format}
              onChange={setFormat}
              ariaLabel="Export format"
              className="export-format-toggle"
            />
            <p className="u-text--muted p-text--small">
              {format === "xlsx"
                ? "Ready to send: question ID, question and final response (the edited answer where there is one), formatted and grouped by section. Unanswered questions are included with a blank response."
                : "Every column, unformatted: question, original answer, edited answer, context URL and rating."}
            </p>
            <p className="u-text--muted p-text--small">
              {!docId
                ? "This doc is not in the shared list, so there is nothing to remove."
                : isAdmin
                  ? "Export and remove downloads the file and then takes this doc out of the shared list, so the team stops seeing docs nobody works on anymore. You will be asked to confirm before anything is removed."
                  : "Export downloads the file and adds it to the completed list. Removing the doc from the shared list afterwards is for admins."}
            </p>
            <footer className="p-modal__footer">
              <button
                className="p-button--base u-no-margin--bottom"
                onClick={() => setStage("closed")}
                disabled={preparing}
              >
                Cancel
              </button>
              {docId && (
                <button
                  className="p-button--negative u-no-margin--bottom"
                  onClick={handleExportAndRemove}
                  disabled={!isAdmin || preparing}
                  title={isAdmin ? undefined : ADMIN_ONLY_HINT}
                >
                  Export and remove
                </button>
              )}
              <button
                className="p-button--positive u-no-margin--bottom"
                onClick={handleExportOnly}
                disabled={preparing}
              >
                {preparing ? "Preparing…" : "Export"}
              </button>
            </footer>
          </div>
        </div>
      )}

      {stage === "confirm-remove" && (
        <div
          className="p-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="export-remove-doc-title"
        >
          <div className="p-modal__dialog">
            <header className="p-modal__header">
              <h2 className="p-modal__title" id="export-remove-doc-title">
                Remove this doc from the shared list?
              </h2>
            </header>
            <div className="remove-member-modal__body">
              <i className="p-icon--file p-icon--large"></i>
              <div>
                <p className="u-no-margin--bottom"><strong>{sourceFilename ?? "This doc"}</strong></p>
                <p className="u-text--muted p-text--small u-no-margin--bottom">
                  Exported as {downloadName}
                </p>
              </div>
            </div>
            <p>
              The export has downloaded, so that is your copy. Removing takes the doc out of the file
              loader for everyone, and it cannot be undone.
            </p>
            <footer className="p-modal__footer">
              <button
                className="p-button--base u-no-margin--bottom"
                onClick={() => setStage("closed")}
                disabled={removing}
              >
                Cancel
              </button>
              <button
                className="p-button--negative u-no-margin--bottom"
                onClick={confirmRemove}
                disabled={removing}
              >
                {removing ? "Removing…" : "Remove"}
              </button>
            </footer>
          </div>
        </div>
      )}
    </>
  );
}
