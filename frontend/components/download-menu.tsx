"use client";

import { useEffect, useId, useRef, useState } from "react";

interface DownloadMenuProps {
  onReport: () => void;
  onJson: () => void;
  inDock?: boolean;
}

// One "Download" button that opens the two download choices. Closes on a
// choice, Escape, or a click outside it.
export function DownloadMenu({ onReport, onJson, inDock = false }: DownloadMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    function onPointer(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        toggleRef.current?.focus();
      }
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function choose(action: () => void) {
    setOpen(false);
    toggleRef.current?.focus();
    action();
  }

  return (
    <div
      className="download-menu"
      ref={rootRef}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        ref={toggleRef}
        className={inDock ? "button secondary dock-download" : "button primary"}
        type="button"
        aria-label={inDock ? "Download from dock" : undefined}
        title={inDock ? "Download" : undefined}
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((value) => !value)}
      >
        {inDock ? (
          <svg
            viewBox="0 0 24 24"
            width="20"
            height="20"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" />
          </svg>
        ) : (
          <>
            Download <span aria-hidden="true">▾</span>
          </>
        )}
      </button>
      <div id={listId} className="download-menu-list" hidden={!open}>
        <button type="button" onClick={() => choose(onReport)}>
          Download report
          <small>Readable HTML, with any chat</small>
        </button>
        <button type="button" onClick={() => choose(onJson)}>
          Export JSON
          <small>The full findings data</small>
        </button>
      </div>
    </div>
  );
}
