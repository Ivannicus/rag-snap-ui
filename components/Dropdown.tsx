"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { lockPageScroll } from "@/lib/scrollLock";

/**
 * The app's single-choice dropdown. **Use this, never a native `<select>`.**
 *
 * A native select's open list is drawn by the browser: its height, its width (as wide as its longest
 * option) and its scrollbar are all out of the page's reach, so it was the one scroller in the app that
 * could not follow the dropdown rule — a capped list with the app's own scrollbar in a reserved gutter
 * (`dropdown-list` in `globals.scss`). This draws its list itself, so it can:
 *
 * - the list is never taller than `$dropdown-max-height` and scrolls inside it with `app-scrollbar`, in a
 *   gutter reserved whether or not it is needed (`scrollbar-gutter: stable`), so the bar fills a fixed
 *   slot instead of pushing the options sideways when it appears;
 * - the list is as wide as its trigger (never narrower than `PANEL_MIN_WIDTH`), and long labels end in
 *   "…" with the full text on hover, instead of the list growing past the box;
 * - the closed box can say more than the option does (`selectedLabel`, e.g. "Assignee: Alice Smith").
 *
 * The trigger draws exactly as a Vanilla `select` does — `.app-dropdown__trigger` extends `select` in the
 * stylesheet — so anything sized for a select still fits. Keyboard: arrows, Home/End, Enter or Space to
 * pick, Escape to close, Tab to move on, and typing jumps to the next option starting with those letters.
 * The panel is `position: fixed` from the trigger's rectangle, like the team-member pickers, so it is not
 * clipped by a scrolling or `overflow: hidden` ancestor; it opens upwards when there is no room below.
 */

export interface DropdownOption<V extends string> {
  value: V;
  label: string;
  /** What the closed box says while this option is chosen, when the label alone would be ambiguous. */
  selectedLabel?: string;
}

export interface DropdownGroup<V extends string> {
  /** A heading over the group's options. Omit for options that stand on their own (e.g. "All"). */
  label?: string;
  options: readonly DropdownOption<V>[];
}

interface Props<V extends string> {
  value: V;
  onChange: (value: V) => void;
  groups: readonly DropdownGroup<V>[];
  /** Names the control for assistive tech; also the trigger's tooltip when nothing longer is needed. */
  ariaLabel: string;
  /** Extra classes on the trigger, which is what carries the dropdown's size and any tint. */
  className?: string;
  disabled?: boolean;
  /**
   * What the closed box says when `value` is not one of the options. Without it the box shows the first
   * option's label, as a native select would. Either way it is never blank: an empty box gave no sign of
   * what the control was set to.
   */
  placeholder?: string;
}

/** The narrowest an open list is drawn, so a small trigger (a table cell's status) still has readable options. */
const PANEL_MIN_WIDTH = 192; // 12rem
/** Mirrors `$dropdown-max-height` (20rem) plus the panel's padding, to decide whether it fits below. */
const PANEL_MAX_HEIGHT = 336;
const GAP = 4;
const TYPEAHEAD_RESET_MS = 600;

interface PanelPlacement {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
}

export default function Dropdown<V extends string>({
  value,
  onChange,
  groups,
  ariaLabel,
  className,
  disabled = false,
  placeholder,
}: Props<V>) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<PanelPlacement | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const typeahead = useRef({ text: "", at: 0 });
  const baseId = useId();

  const options = groups.flatMap((g) => g.options);
  const selectedIndex = options.findIndex((o) => o.value === value);
  const selected = options[selectedIndex];
  const fallback = options[0];
  const triggerText = selected
    ? selected.selectedLabel ?? selected.label
    : placeholder ?? (fallback ? fallback.selectedLabel ?? fallback.label : "");
  const optionId = (i: number) => `${baseId}-opt-${i}`;

  // Close on a press anywhere else. `pointerdown` rather than a capturing `click` that cancels the
  // event: the press that closes this one still lands on whatever it was aimed at, so clicking another
  // dropdown's trigger opens it in one click instead of two.
  useEffect(() => {
    if (!open) return;
    function handlePointerDown(e: PointerEvent) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [open]);

  // The panel is placed once, at open, so anything that would move the trigger closes it instead — a
  // scroll outside the list, or a resize. The page itself is held still while open (`lockPageScroll`),
  // as the team-member pickers do, so a wheel past the end of the list cannot chain to it.
  useEffect(() => {
    if (!open) return;
    function handleScroll(e: Event) {
      if (listRef.current && listRef.current.contains(e.target as Node)) return;
      setOpen(false);
    }
    function handleResize() {
      setOpen(false);
    }
    window.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    window.addEventListener("resize", handleResize);
    const unlock = lockPageScroll();
    return () => {
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
      unlock();
    };
  }, [open]);

  // Focus moves into the list on open so the keyboard drives it, and the active option is kept in view.
  useEffect(() => {
    if (open) listRef.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    document.getElementById(`${baseId}-opt-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, baseId]);

  function openPanel(startAt?: number) {
    const trigger = triggerRef.current;
    if (!trigger || disabled) return;
    const rect = trigger.getBoundingClientRect();
    const width = Math.max(rect.width, PANEL_MIN_WIDTH);
    // Kept inside the window horizontally: a trigger near the right edge opens leftwards from its end.
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const roomBelow = window.innerHeight - rect.bottom;
    const openUp = roomBelow < PANEL_MAX_HEIGHT && rect.top > roomBelow;
    setPlacement(
      openUp
        ? { left, width, bottom: window.innerHeight - rect.top + GAP }
        : { left, width, top: rect.bottom + GAP }
    );
    setActiveIndex(startAt ?? (selectedIndex >= 0 ? selectedIndex : 0));
    setOpen(true);
  }

  function close(refocus: boolean) {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  }

  function choose(index: number) {
    const option = options[index];
    if (option && option.value !== value) onChange(option.value);
    close(true);
  }

  function handleTriggerKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      openPanel();
    }
  }

  /** `at` is the key event's own timestamp, so this stays a pure function of the input. */
  function jumpByTyping(char: string, at: number) {
    const now = at;
    const t = typeahead.current;
    t.text = now - t.at > TYPEAHEAD_RESET_MS ? char : t.text + char;
    t.at = now;
    const needle = t.text.toLowerCase();
    const count = options.length;
    // A single repeated letter cycles through the options starting with it; otherwise match the prefix.
    const start = t.text.length === 1 ? activeIndex + 1 : activeIndex;
    for (let k = 0; k < count; k++) {
      const i = (start + k + count) % count;
      if (options[i].label.toLowerCase().startsWith(needle)) {
        setActiveIndex(i);
        return;
      }
    }
  }

  function handleListKeyDown(e: KeyboardEvent<HTMLUListElement>) {
    const last = options.length - 1;
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        setActiveIndex((i) => Math.min(last, i + 1));
        break;
      case "ArrowUp":
        e.preventDefault();
        setActiveIndex((i) => Math.max(0, i - 1));
        break;
      case "Home":
        e.preventDefault();
        setActiveIndex(0);
        break;
      case "End":
        e.preventDefault();
        setActiveIndex(last);
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        if (activeIndex >= 0) choose(activeIndex);
        break;
      case "Escape":
        e.preventDefault();
        e.stopPropagation(); // inside a modal, Escape closes the list, not the dialog
        close(true);
        break;
      case "Tab":
        close(false);
        break;
      default:
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) jumpByTyping(e.key, e.timeStamp);
    }
  }

  // Each group's first index into the flat `options` list, which is what the keyboard moves through.
  const groupStarts = groups.reduce<number[]>(
    (starts, group, g) => [...starts, g === 0 ? 0 : starts[g - 1] + groups[g - 1].options.length],
    []
  );

  return (
    <div className="app-dropdown" ref={wrapperRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`app-dropdown__trigger${className ? ` ${className}` : ""}`}
        onClick={() => (open ? close(false) : openPanel())}
        onKeyDown={handleTriggerKeyDown}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${ariaLabel}: ${triggerText}`}
        title={triggerText}
        disabled={disabled}
      >
        {triggerText}
      </button>

      {open && placement && (
        <div
          className="p-card app-dropdown__panel"
          style={{
            left: placement.left,
            width: placement.width,
            top: placement.top,
            bottom: placement.bottom,
          }}
        >
          <ul
            ref={listRef}
            role="listbox"
            tabIndex={-1}
            aria-label={ariaLabel}
            aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
            onKeyDown={handleListKeyDown}
            className="app-dropdown__list"
          >
            {groups.map((group, g) => {
              const items = group.options.map((option, k) => {
                const i = groupStarts[g] + k;
                return (
                  <li
                    key={option.value}
                    id={optionId(i)}
                    role="option"
                    aria-selected={option.value === value}
                    title={option.label}
                    className={`app-dropdown__option${i === activeIndex ? " is-active" : ""}${
                      option.value === value ? " is-selected" : ""
                    }`}
                    onPointerEnter={() => setActiveIndex(i)}
                    onClick={() => choose(i)}
                  >
                    {option.label}
                  </li>
                );
              });
              if (!group.label) return items;
              const headingId = `${baseId}-group-${g}`;
              return (
                <li key={`group-${g}`} role="presentation" className="app-dropdown__group">
                  <span id={headingId} className="app-dropdown__group-label" title={group.label}>
                    {group.label}
                  </span>
                  <ul role="group" aria-labelledby={headingId} className="app-dropdown__group-list">
                    {items}
                  </ul>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
