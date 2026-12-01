"use client";

// The persistent but unobtrusive sync indicator. One small pill in the Topbar
// that is invisible when everything is fine, turns into a state word when it
// isn't, and opens a tray listing exactly what is waiting, syncing or failed —
// every user-generated operation has a known state, and none of them disappear.
//
// States:
//   ONLINE   — nothing queued, nothing failed: no pill at all.
//   OFFLINE  — the browser believes the network is gone. Drafts and queueing
//              still work; the pill says so without alarming anyone.
//   PENDING  — N operations are queued, waiting to sync.
//   SYNCING  — the queue is draining right now.
//   FAILED   — at least one operation the server refused; its reason is in the
//              tray, with a Retry and a Cancel.
//
// Cancelling is deliberate, never one click: Cancel moves the operation to a
// recoverable archive (payload intact, kept a month), and erasing it from the
// archive takes a second explicit confirmation. The only way business input
// dies is the user asking twice to delete it.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSync } from "@/components/layout/SyncProvider";
import { useOfflineReadiness } from "@/lib/offline-readiness";
import { CommandReview } from "./PendingWork";
import { canCancel } from "@/lib/command-sync";

const KIND_LABEL: Record<string, string> = {
  quotation: "Quotation",
  expense: "Expenses",
  payment: "Payments",
};

export function SyncStatus() {
  const { online, entries, commands, syncing, retry, cancel, cancelled, restore, deleteCancelled, storageWarning, syncNow } = useSync();
  const [reviewId, setReviewId] = useState<string | null>(null);
  const reviewing = commands.find(row => row.id === reviewId);
  // Truthful offline readiness: "ready" only when every reference kind the
  // quotation/expense/payment forms need is in this browser's cache, "limited"
  // when some are missing, "preparing" while the prep fetch is in flight.
  const readiness = useOfflineReadiness();
  const [open, setOpen] = useState(false);
  // The id armed for its second, confirming click — cancel first, then "Yes".
  const [cancelArmedId, setCancelArmedId] = useState<string | null>(null);
  const [deleteArmedId, setDeleteArmedId] = useState<string | null>(null);
  const trayRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ top: 56, right: 8 });

  const pending = entries.filter((e) => e.status === "pending").length;
  const failed = entries.filter((e) => e.status === "failed").length;

  // Click anywhere else, or Esc, closes the tray and drops any armed confirm.
  useEffect(() => {
    if (!open) return;
    function place() {
      const anchor = trayRef.current?.getBoundingClientRect();
      const width=panelRef.current?.offsetWidth??Math.min(512,window.innerWidth-16);
      if (anchor) setPosition({ top: Math.max(8,Math.min(anchor.bottom + 4, window.innerHeight - 120)), right: Math.min(Math.max(8,window.innerWidth-width-8),Math.max(8, window.innerWidth - anchor.right)) });
    }
    place();
    function onDown(e: PointerEvent) {
      if (!trayRef.current?.contains(e.target as Node) && !panelRef.current?.contains(e.target as Node)) {
        setOpen(false);
        setCancelArmedId(null);
        setDeleteArmedId(null);
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
        setCancelArmedId(null);
        setDeleteArmedId(null);
      }
    }
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  // Nothing to say: online, nothing queued, nothing failed, and nothing being
  // prepared. (Online + limited is not a problem — the server is authoritative
  // and reachable — so the pill stays quiet; offline + limited is the honest
  // warning.)
  if (online && readiness !== "preparing" && entries.length === 0 && cancelled.length === 0 && !storageWarning && !reviewing) return null;

  const label = !online
    ? readiness === "ready"
      ? "Offline — ready"
      : "Offline — limited"
    : syncing
      ? "Syncing…"
      : pending > 0
        ? `${pending} to sync`
        : failed > 0
          ? `${failed} failed`
          : readiness === "preparing"
            ? "Preparing offline data…"
            : "Synced";

  const tone = !online
    ? "border-amber-600 bg-amber-100 text-amber-900"
    : failed > 0
      ? "border-red-600 bg-red-100 text-red-900"
      : "border-navy-800/30 bg-navy-800/5 text-navy-800";

  return (
    <div ref={trayRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => {
          if (open) setOpen(false);
          else {
            setOpen(true);
            setCancelArmedId(null);
            setDeleteArmedId(null);
            void syncNow();
          }
        }}
        aria-expanded={open}
        aria-controls="sync-status-tray"
        aria-label="Synchronisation status"
        className={`flex h-7 items-center gap-1.5 rounded border px-2 text-xs font-medium ${tone}`}
      >
        {/* A tiny pulse for the syncing state — motion that says "working", not
            an alarm. */}
        <span
          className={`h-1.5 w-1.5 rounded-full bg-current ${syncing ? "animate-pulse" : ""}`}
          aria-hidden
        />
        {label}
      </button>

      {open && createPortal(
        <div id="sync-status-tray" ref={panelRef} role="region" aria-label="Synchronisation details" style={{ ...position, maxHeight: `calc(100dvh - ${position.top + 8}px)` }} className="fixed z-[100] w-[min(32rem,calc(100vw-1rem))] overflow-auto rounded-md border border-sand bg-white p-3 shadow-xl print:hidden">
          <div className="flex items-center justify-between pb-2">
            <p className="text-sm font-semibold text-navy-800">
              {!online
                ? readiness === "ready"
                  ? "Offline — ready"
                  : "Offline — limited data"
                : "Waiting to sync"}
            </p>
            {!online && (
              <p className="text-xs text-steel">
                {readiness === "ready"
                  ? "Everything the quotation, expense and payment forms need is cached — queueing works normally."
                  : "Queueing still works; some form lists may be missing until you reconnect."}
              </p>
            )}
          </div>

          {storageWarning && (
            <p className="mb-2 rounded border border-red-600 bg-red-100 px-2 py-1.5 text-xs text-red-900">
              {storageWarning}
            </p>
          )}

          {entries.length === 0 && cancelled.length === 0 ? (
            <p className="py-2 text-sm text-steel">Nothing waiting.</p>
          ) : (
            <ul className="max-h-72 overflow-auto">
              {entries.map((entry) => (
                <li key={entry.id} className="flex items-start justify-between gap-2 border-t border-sand py-2 text-sm">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-ink">{entry.label}</p>
                    <p className="text-xs text-steel">
                      {KIND_LABEL[entry.kind] ?? entry.kind} · {new Date(entry.createdAt).toLocaleString()}
                    </p>
                    {entry.status === "failed" && entry.lastError && (
                      <p className="mt-1 text-xs text-error">{entry.lastError}</p>
                    )}
                    {entry.status === "syncing" && <p className="mt-1 text-xs text-steel">Syncing…</p>}
                    {entry.status === "pending" && <p className="mt-1 text-xs text-steel">Waiting…</p>}
                    {cancelArmedId === entry.id && (
                      <p className="mt-1 text-xs text-error">
                        Cancelled work stays recoverable until you explicitly delete it.
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button type="button" className="text-xs text-navy-800" onClick={() => { setReviewId(entry.id); setOpen(false); }}>Review</button>
                    {entry.status === "failed" && (
                      <button
                        type="button"
                        onClick={() => retry(entry.id)}
                        className="rounded border border-sand px-2 py-1 text-xs font-medium text-navy-800 hover:bg-ivory"
                      >
                        Retry
                      </button>
                    )}
                    {/* Cancel, never one click: the first click arms the
                        confirmation, the second moves the entry to the archive.
                        Anything else (Retry, closing the tray) disarms it. */}
                    <button
                      type="button"
                      disabled={!commands.some(row => row.id === entry.id && canCancel(row))}
                      onClick={() => {
                        if (cancelArmedId === entry.id) {
                          cancel(entry.id);
                          setCancelArmedId(null);
                        } else {
                          setCancelArmedId(entry.id);
                          setDeleteArmedId(null);
                        }
                      }}
                      className={`rounded border px-2 py-1 text-xs ${
                        cancelArmedId === entry.id
                          ? "border-red-600 bg-red-100 font-semibold text-red-900"
                          : "border-sand text-steel hover:bg-ivory"
                      }`}
                      title="Cancellation is available before sending or after a confirmed refusal. Input stays recoverable."
                    >
                      {cancelArmedId === entry.id ? "Yes, cancel" : "Cancel"}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {cancelled.length > 0 && (
            <div className="border-t border-sand pt-2">
              <p className="pb-1 text-xs font-semibold uppercase tracking-wide text-steel">
                Cancelled ({cancelled.length}) — recoverable
              </p>
              <ul className="max-h-40 overflow-auto">
                {cancelled.map((entry) => (
                  <li key={entry.id} className="flex items-start justify-between gap-2 border-t border-sand py-1.5 text-sm">
                    <div className="min-w-0">
                      <p className="truncate font-medium text-ink">{entry.label}</p>
                      <p className="text-xs text-steel">
                        {KIND_LABEL[entry.kind] ?? entry.kind} · {new Date(entry.cancelledAt).toLocaleString()}
                      </p>
                      {deleteArmedId === entry.id && (
                        <p className="mt-1 text-xs text-error">This permanently erases the only copy.</p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => restore(entry.id)}
                        className="rounded border border-sand px-2 py-1 text-xs font-medium text-navy-800 hover:bg-ivory"
                      >
                        Restore
                      </button>
                      {/* Two clicks to destroy: the archive exists so that a
                          cancel is never fatal, and leaving it needs the same
                          care. */}
                      <button
                        type="button"
                        onClick={() => {
                          if (deleteArmedId === entry.id) {
                            deleteCancelled(entry.id);
                            setDeleteArmedId(null);
                          } else {
                            setDeleteArmedId(entry.id);
                            setCancelArmedId(null);
                          }
                        }}
                        className={`rounded border px-2 py-1 text-xs ${
                          deleteArmedId === entry.id
                            ? "border-red-600 bg-red-100 font-semibold text-red-900"
                            : "border-sand text-steel hover:bg-ivory"
                        }`}
                      >
                        {deleteArmedId === entry.id ? "Delete forever" : "Delete"}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <p className="border-t border-sand pt-2 text-xs text-steel">
            Saved work stays on this device until confirmed. Retries reuse the same save ID to prevent duplicate records.
          </p>
        </div>, document.body
      )}
      {reviewing && createPortal(<div className="relative z-[110] print:hidden"><CommandReview key={reviewing.id} entry={reviewing} onClose={() => setReviewId(null)} /></div>, document.body)}
    </div>
  );
}
