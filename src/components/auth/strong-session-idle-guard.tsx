"use client";

import * as React from "react";
import { useEffect, useState } from "react";

import { BriefingPanel } from "@/components/shell";
import {
  STRONG_SESSION_IDLE_MS,
  strongSessionIdleFor,
  touchStrongSessionActivity,
} from "@/lib/auth/strong-session";
import { ConfirmIdentity } from "./confirm-identity";

const ACTIVITY_EVENTS = ["pointerdown", "keydown", "scroll"] as const;

/**
 * The 15-minute idle re-prompt for vault pages (PRD 44). While the person is
 * active the children stay up. After 15 minutes without a tap, key or scroll
 * (including time spent with the tab in the background, or a reload after a
 * long gap) the children are unmounted and "Confirm it's you" takes their
 * place, so nothing sensitive sits open on an unattended screen.
 *
 * This is a screen lock, not an authorization rule: it protects the open tab.
 * Who may read vault rows is decided by RLS.
 */
export function StrongSessionIdleGuard({
  userId,
  children,
  idleMs = STRONG_SESSION_IDLE_MS,
}: {
  userId: string;
  children: React.ReactNode;
  idleMs?: number;
}) {
  const [locked, setLocked] = useState(false);

  useEffect(() => {
    if (locked) return;

    const check = () => {
      const idle = strongSessionIdleFor();
      if (idle !== null && idle >= idleMs) setLocked(true);
    };

    // First arrival in this tab: start the clock. A stale stamp from an
    // earlier visit is left alone so the check below locks straight away.
    if (strongSessionIdleFor() === null) touchStrongSessionActivity();
    check();

    let lastWrite = 0;
    const onActivity = () => {
      const now = Date.now();
      // Never let activity "rescue" a session that has already idled out.
      const idle = strongSessionIdleFor(now);
      if (idle !== null && idle >= idleMs) {
        setLocked(true);
        return;
      }
      if (now - lastWrite > 5_000) {
        lastWrite = now;
        touchStrongSessionActivity(now);
      }
    };

    const timer = window.setInterval(check, 15_000);
    document.addEventListener("visibilitychange", check);
    for (const name of ACTIVITY_EVENTS) {
      window.addEventListener(name, onActivity, { passive: true });
    }
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      for (const name of ACTIVITY_EVENTS) {
        window.removeEventListener(name, onActivity);
      }
    };
  }, [locked, idleMs]);

  if (locked) {
    return (
      <BriefingPanel className="max-w-xl">
        <ConfirmIdentity
          userId={userId}
          reason="idle"
          onConfirmed={() => {
            touchStrongSessionActivity();
            setLocked(false);
          }}
        />
      </BriefingPanel>
    );
  }

  return <>{children}</>;
}
