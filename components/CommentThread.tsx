"use client";

import { useState } from "react";
import TeamMemberAvatar from "./TeamMemberAvatar";
import { formatTimestamp } from "@/lib/utils";
import { JUDGE_AUTHOR_ID } from "@/lib/judge";
import type { QuestionComment } from "@/lib/types";

interface Props {
  /** The question this thread belongs to, for labelling the form. */
  questionId: string;
  /** Oldest first, as `subscribeToSession` decodes them. Missing means no comments yet. */
  comments?: QuestionComment[];
  /** The signed-in user's TeamMember.id, or undefined before the team bank has said who that is. */
  myMemberId?: string;
  /**
   * Whether the question is approved. Posting a comment, or reopening the LLM judge's, withdraws that
   * approval, so both go through `onConfirmWithdraw` first.
   */
  approved?: boolean;
  /**
   * Ask before an action that withdraws the approval. `proceed` does the action; the caller withdraws the
   * approval once it has gone through (a promise that rejects means it did not).
   */
  onConfirmWithdraw: (kind: "add" | "reopen-judge", proceed: () => Promise<void> | void) => void;
  /**
   * Why this user may not reopen the LLM judge's comment, or undefined when they may. Reopening it is
   * the section reviewer's alone; anyone may reopen anybody else's.
   */
  judgeReopenDisabledReason?: string;
  /** Rejects when the comment did not reach the server. */
  onAdd: (text: string) => Promise<void>;
  onSetResolved: (commentId: string, resolved: boolean) => void;
  onDelete: (commentId: string) => void;
}

/**
 * A question's comments: critiques for whoever answered it, and the reviewer's reasons for not
 * approving it. Anyone signed in may comment, resolve and reopen; only a comment's author may delete it.
 * The exception is the LLM judge's comment, which only the section reviewer may reopen.
 *
 * On an approved question, posting a comment or reopening the judge's withdraws the approval, after an
 * "are you sure" (`onConfirmWithdraw`, drawn by `QuestionCard`). Reopening anybody else's comment does
 * not: it is a note coming back up, not a fresh objection.
 *
 * Open comments come first, oldest first, so the thread reads as a conversation. Resolved ones drop to
 * the bottom and fade — still there to read, but no longer asking for anything. Not gated on approval:
 * a signed-off answer can still collect a note for next time.
 */
export default function CommentThread({
  questionId,
  comments = [],
  myMemberId,
  approved = false,
  judgeReopenDisabledReason,
  onConfirmWithdraw,
  onAdd,
  onSetResolved,
  onDelete,
}: Props) {
  const [draft, setDraft] = useState("");

  const open = comments.filter((c) => !c.resolved);
  const resolved = comments.filter((c) => c.resolved);
  const canComment = myMemberId !== undefined;

  /**
   * Clear the box straight away, as a posted comment should — RTDB draws the new comment into the thread
   * at once from its local cache, and offline the write just waits rather than failing. But if the server
   * refuses it, RTDB takes it back out of the thread, so the text goes back in the box rather than being
   * lost; in front of anything typed since, so neither is lost.
   *
   * On an approved question the text stays in the box until the confirmation is accepted, so cancelling
   * loses nothing.
   */
  function submit() {
    const text = draft.trim();
    if (!text || !canComment) return;
    if (approved) {
      onConfirmWithdraw("add", () => post(text));
      return;
    }
    post(text).catch(() => {});
  }

  /** Resolves once the comment has landed; rejects (after giving the text back) if it was refused. */
  function post(text: string): Promise<void> {
    setDraft("");
    const posted = onAdd(text);
    posted.catch(() => {
      setDraft((current) => (current.trim() ? `${text}\n\n${current}` : text));
    });
    return posted;
  }

  return (
    <div className="comment-thread">
      <p className="comment-thread__heading p-text--small-caps u-no-margin--bottom">
        Comments
        {comments.length > 0 && (
          <span className="u-text--muted">
            {" "}· {open.length} open{resolved.length > 0 ? `, ${resolved.length} resolved` : ""}
          </span>
        )}
      </p>

      {comments.length > 0 && (
        <ul className="comment-thread__list p-list">
          {[...open, ...resolved].map((comment) => {
            const isJudge = comment.authorId === JUDGE_AUTHOR_ID;
            const reopenBlocked = isJudge ? judgeReopenDisabledReason : undefined;
            const reopen = () => onSetResolved(comment.id, false);
            return (
              <li
                key={comment.id}
                className={`comment-thread__item${comment.resolved ? " is-resolved" : ""}`}
              >
                <div className="comment-thread__meta">
                  <TeamMemberAvatar
                    member={{ name: comment.authorName, photoURL: comment.authorPhoto }}
                    size="small"
                  />
                  <span className="comment-thread__author">{comment.authorName}</span>
                  <span className="u-text--muted p-text--small u-no-margin--bottom">
                    {formatTimestamp(comment.createdAt)}
                  </span>
                  <span className="comment-thread__actions">
                    {comment.resolved ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isJudge && approved) onConfirmWithdraw("reopen-judge", reopen);
                          else reopen();
                        }}
                        disabled={!canComment || reopenBlocked !== undefined}
                        title={
                          reopenBlocked ??
                          (isJudge && approved
                            ? "Reopen this comment. This withdraws the question's approval."
                            : "Reopen this comment")
                        }
                        className="p-button--base is-dense u-no-margin--bottom comment-thread__reopen"
                      >
                        <i className="p-icon--restart" aria-hidden></i> Reopen
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); onSetResolved(comment.id, true); }}
                        disabled={!canComment}
                        className="p-button--base is-dense u-no-margin--bottom"
                      >
                        <i className="p-icon--success" aria-hidden></i> Resolve
                      </button>
                    )}
                    {comment.authorId === myMemberId && (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); onDelete(comment.id); }}
                        title="Delete your comment"
                        className="p-button--base is-dense u-no-margin--bottom"
                      >
                        <i className="p-icon--delete">
                          <span className="u-off-screen">Delete comment</span>
                        </i>
                      </button>
                    )}
                  </span>
                </div>
                <p className="comment-thread__text u-no-margin--bottom">{comment.text}</p>
                {comment.resolved && (
                  <p className="comment-thread__resolved u-text--muted p-text--small u-no-margin--bottom">
                    <i className="p-icon--success" aria-hidden></i> Resolved by {comment.resolved.byName}
                    {" · "}
                    {formatTimestamp(comment.resolved.at)}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <div className="comment-thread__form">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // Ctrl/⌘+Enter posts; plain Enter is a newline, since a critique can run to a few lines.
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              submit();
            }
          }}
          rows={2}
          placeholder={canComment ? "Leave a comment…" : "Loading your profile…"}
          disabled={!canComment}
          aria-label={`Comment on question ${questionId}`}
          className="comment-thread__input u-no-margin--bottom"
        />
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); submit(); }}
          disabled={!canComment || !draft.trim()}
          className="p-button--positive is-dense u-no-margin--bottom"
        >
          Comment
        </button>
      </div>
    </div>
  );
}
