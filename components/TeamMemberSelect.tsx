"use client";

import { useEffect, useRef, useState, type MouseEvent } from "react";
import TeamMemberAvatar from "./TeamMemberAvatar";
import { lockPageScroll } from "@/lib/scrollLock";
import type { TeamMember } from "@/lib/types";

interface Props {
  label: string;
  value?: string;
  /**
   * The people this control offers — not necessarily the whole team bank. Callers may hand it a subset
   * (the section pickers offer a project's owners alone), so anything it needs about a member has to come
   * from this list.
   */
  teamMembers: TeamMember[];
  /**
   * Shown in place of the member list when `teamMembers` is empty, to say *why* it is empty and where the
   * fix is. Without it an intentionally restricted list looks like a broken dropdown.
   */
  emptyHint?: string;
  onSelect: (memberId: string) => void;
  onClear: () => void;
}

export default function TeamMemberSelect({
  label,
  value,
  teamMembers,
  emptyHint,
  onSelect,
  onClear,
}: Props) {
  const [open, setOpen] = useState(false);
  const [panelPosition, setPanelPosition] = useState<{ top: number; left: number; width: number } | null>(
    null
  );
  const wrapperRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const selected = teamMembers.find((m) => m.id === value);

  useEffect(() => {
    if (!open) return;
    function handleClickOutside(e: globalThis.MouseEvent) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        e.stopPropagation();
        e.preventDefault();
        setOpen(false);
      }
    }
    document.addEventListener("click", handleClickOutside, true);
    return () => document.removeEventListener("click", handleClickOutside, true);
  }, [open]);

  // Close on scroll, since the panel is position:fixed at coordinates computed
  // once at open time and won't track the trigger button as the page scrolls.
  // Ignores scroll events from inside the panel's own member list.
  useEffect(() => {
    if (!open) return;
    function handleScroll(e: Event) {
      if (wrapperRef.current && wrapperRef.current.contains(e.target as Node)) {
        return;
      }
      setOpen(false);
    }
    window.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    return () => window.removeEventListener("scroll", handleScroll, true);
  }, [open]);

  // ...and while it is open, hold the page still, so the only thing a wheel can move is the member list.
  // Without this, scrolling to the end of the list chained to the document, the page moved, and the
  // effect above shut the panel mid-choice. See `lockPageScroll`.
  useEffect(() => {
    if (!open) return;
    return lockPageScroll();
  }, [open]);

  function handleToggleOpen(e: MouseEvent) {
    e.stopPropagation();
    if (!open && buttonRef.current) {
      // The list is exactly as wide as the box it drops from, and lines up with its left edge — the
      // dropdown rule's "as wide as its trigger". The box is the bordered section-header slot when there
      // is one (the trigger sits inside its padding), otherwise the trigger itself.
      const anchor = buttonRef.current.closest(".section-header__block") ?? buttonRef.current;
      const rect = anchor.getBoundingClientRect();
      setPanelPosition({ top: rect.bottom + 4, left: rect.left, width: rect.width });
    }
    setOpen((o) => !o);
  }

  function handleChoose(e: MouseEvent, memberId: string) {
    e.stopPropagation();
    if (memberId) onSelect(memberId);
    else onClear();
    setOpen(false);
  }

  return (
    <div className="team-member-select" ref={wrapperRef}>
      {/* The label sits inside the button so the whole box is the click target, not just the name.
          A bare <button> is used rather than p-button--base, whose own padding, border radius and
          hover colours would fight the square section-header box styling. */}
      <button
        ref={buttonRef}
        type="button"
        onClick={handleToggleOpen}
        aria-expanded={open}
        aria-haspopup="true"
        // The name is ellipsed when its slot is too narrow for it, so the whole of it is on hover.
        title={`${label} ${selected ? selected.name : "Unassigned"}`}
        className="team-member-select__trigger u-no-margin--bottom"
      >
        <span className="team-member-select__label">{label}</span>
        {selected && <TeamMemberAvatar member={selected} size="small" />}
        <span className="team-member-select__trigger-label">
          {selected ? selected.name : "Unassigned"}
        </span>
        <i className={open ? "p-icon--chevron-up" : "p-icon--chevron-down"}></i>
      </button>

      {open && panelPosition && (
        <div
          className="p-card team-member-select__panel"
          style={{ top: panelPosition.top, left: panelPosition.left, width: panelPosition.width }}
        >
          <ul className="team-member-select__list">
            <li>
              <button
                type="button"
                onClick={(e) => handleChoose(e, "")}
                className="team-member-select__option"
              >
                Unassigned
              </button>
            </li>
            {/* Kept above the list, not instead of it: Unassigned stays available so an assignment made
                before the list narrowed can still be cleared from here. */}
            {teamMembers.length === 0 && emptyHint && (
              <li>
                <span className="team-member-select__empty u-text--muted">{emptyHint}</span>
              </li>
            )}
            {teamMembers.map((m) => (
              <li key={m.id}>
                <button
                  type="button"
                  onClick={(e) => handleChoose(e, m.id)}
                  className="team-member-select__option"
                >
                  <TeamMemberAvatar member={m} />
                  {/* Ellipsed, with the whole name on hover: the list is only as wide as its box now. */}
                  <span className="team-member-select__option-name" title={m.name}>
                    {m.name}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
