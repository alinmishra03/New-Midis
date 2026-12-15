"use client";

import { Cake, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { birthdayPopupAction } from "@/app/crm/(app)/birthday-popup-actions";
import { buttonClass } from "./ui";

export type BirthdayGreeting = { firstName: string; year: number };

const CONFETTI_COLOURS = ["var(--c-accent)", "#f6b04b", "#2a78d6", "#23714f", "#e0527a", "#8a5cd1"];
// A fixed pattern (no Math.random during render): same on server and client, no hydration mismatch.
const PIECES = Array.from({ length: 26 }, (_, i) => ({
  left: (i * 37) % 100,
  delay: (i % 7) * 0.09,
  drift: ((i * 53) % 60) - 30,
  spin: 240 + ((i * 71) % 360),
  colour: CONFETTI_COLOURS[i % CONFETTI_COLOURS.length]!,
  round: i % 3 === 0,
}));

/**
 * The personal birthday greeting, shown once the portal has loaded, only to
 * the signed-in employee and only on their birthday (decided on the server:
 * crm/services/birthdays.ts → getBirthdayGreeting).
 *
 * Frequency:
 * - The portal frame renders this on a full page load, not on every client
 *   navigation, so moving between pages doesn't bring it back.
 * - Dismissal is stored on the server, so it stays dismissed on every device
 *   and browser; until then it comes back on the next visit that day.
 * - Several tabs: only one shows it at a time (a Web Lock), dismissing it in
 *   one closes it in the others (BroadcastChannel), and a tab that regains
 *   focus asks the server whether it was dismissed elsewhere.
 * localStorage is only a fast local hint, never the source of truth.
 */
export function BirthdayPopup({ greeting, userId }: { greeting: BirthdayGreeting | null; userId: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const release = useRef<(() => void) | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const key = greeting ? `crm-birthday:${userId}:${greeting.year}` : "";
  const hasGreeting = !!greeting;

  const close = useCallback((dismissedHere: boolean) => {
    setOpen(false);
    release.current?.();
    release.current = null;
    if (!dismissedHere) return;
    try {
      localStorage.setItem(`${key}:dismissed`, "1");
    } catch {}
    channel.current?.postMessage("dismissed");
    void birthdayPopupAction("dismissed");
  }, [key]);

  // Decide whether to show it, once the page has finished loading.
  useEffect(() => {
    if (!hasGreeting) return;
    let cancelled = false;
    try {
      channel.current = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(key);
      channel.current?.addEventListener("message", (e) => e.data === "dismissed" && close(false));
    } catch {
      channel.current = null;
    }

    const show = () => {
      if (cancelled) return;
      let dismissedLocally = false;
      try {
        dismissedLocally = localStorage.getItem(`${key}:dismissed`) === "1";
      } catch {}
      // Dismissed in this browser but the server didn't hear it (offline): tell it again, don't show.
      if (dismissedLocally) return void birthdayPopupAction("dismissed");
      const display = () => {
        if (cancelled) return;
        setOpen(true);
        void birthdayPopupAction("shown");
      };
      const locks = (navigator as Navigator & { locks?: LockManager }).locks;
      if (!locks) return display();
      // Held while the greeting is open; another tab gets `null` and stays quiet. Released on close or tab exit.
      void locks.request(key, { ifAvailable: true }, (lock) => {
        if (!lock || cancelled) return;
        display();
        return new Promise<void>((resolve) => {
          release.current = resolve;
        });
      });
    };
    const start = () => window.setTimeout(show, 700);
    let timer: number | undefined;
    if (document.readyState === "complete") timer = start();
    else window.addEventListener("load", () => (timer = start()), { once: true });

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      release.current?.();
      channel.current?.close();
    };
  }, [hasGreeting, key, close]);

  // Back in this tab: was it dismissed on another device meanwhile?
  useEffect(() => {
    if (!open) return;
    const recheck = () => {
      if (document.visibilityState !== "visible") return;
      void birthdayPopupAction("check").then((r) => !r.show && close(false));
    };
    document.addEventListener("visibilitychange", recheck);
    return () => document.removeEventListener("visibilitychange", recheck);
  }, [open, close]);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  if (!greeting) return null;
  return (
    <dialog
      ref={ref}
      aria-labelledby="crm-birthday-title"
      aria-describedby="crm-birthday-body"
      onCancel={(e) => {
        e.preventDefault();
        close(true);
      }}
      onClick={(e) => e.target === ref.current && close(true)}
      className="c-dialog c-birthday m-auto w-[calc(100%-2rem)] max-w-md overflow-hidden rounded-2xl border border-c-border bg-c-surface p-0 text-c-fg shadow-c-lg backdrop:bg-black/45 backdrop:backdrop-blur-[2px]"
    >
      {open && (
        <div className="relative">
          <div aria-hidden className="c-confetti pointer-events-none absolute inset-x-0 top-0 h-full overflow-hidden">
            {PIECES.map((p, i) => (
              <span key={i} style={{ left: `${p.left}%`, animationDelay: `${p.delay}s`, background: p.colour, borderRadius: p.round ? "9999px" : "2px", "--drift": `${p.drift}px`, "--spin": `${p.spin}deg` } as CSSProperties} />
            ))}
          </div>
          <div className="relative bg-gradient-to-b from-c-accent-soft to-c-surface px-6 pt-8 pb-2 text-center">
            <button type="button" onClick={() => close(true)} className="absolute top-3 right-3 rounded-lg p-1.5 text-c-subtle transition-colors hover:bg-c-hover hover:text-c-fg" aria-label="Close">
              <X className="size-4" />
            </button>
            <span className="c-birthday-icon mx-auto flex size-16 items-center justify-center rounded-full bg-c-surface text-c-accent shadow-c-md ring-4 ring-c-accent/15">
              <Cake className="size-8" strokeWidth={1.75} />
            </span>
            <h2 id="crm-birthday-title" className="mt-5 text-2xl font-semibold tracking-[-0.02em]">
              Happy Birthday, {greeting.firstName}!
            </h2>
          </div>
          <div className="relative px-6 pt-3 pb-6 text-center">
            <p id="crm-birthday-body" className="mx-auto max-w-sm text-md leading-relaxed text-c-muted">
              Everyone at MIDIS wishes you a wonderful birthday. May your year ahead be filled with happiness, success, and new achievements.
            </p>
            <p className="mt-3 font-medium text-c-fg">Have a fantastic day!</p>
            <button type="button" autoFocus onClick={() => close(true)} className={buttonClass("primary", "lg", "mt-6 w-full sm:w-auto sm:min-w-44")}>
              Thank you! 🎉
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
