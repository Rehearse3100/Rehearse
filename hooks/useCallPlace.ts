/**
 * useCallPlace.ts
 * A page's place in the waiting line for live calls. The stage component calls join() when
 * the student presses Join: the hook claims a place (POST /api/student/call-place) and
 * keeps asking on a timer, every CALL_PLACE_POLL_SECONDS while in line and every
 * CALL_PLACE_BEAT_SECONDS once it has a place (the same request is the claim, the "is it
 * my turn?" check and the heartbeat). The view it returns says where the page stands
 * (lib/call-place.ts): the stage starts the call when it turns "active", shows the waiting
 * screen while it is "waiting" or "elsewhere", and ends the call when it turns "lost".
 * leave() gives the place back (DELETE); so do closing the page and unmounting.
 *
 * A place is only given while the tab is in front, so a graded call never starts for a
 * student who is looking at another tab; such a student keeps their turn, and the page
 * asks at once when the tab comes back. During a call the page always counts as there.
 * A request that gets no answer changes nothing except at Join (the first check fails) and
 * on the waiting screen (it says so and keeps asking): only a clear answer from the server
 * ends a call. One request at a time. "Too many requests" (429) at Join fails with the
 * server's own sentence for the student; on a later check it counts as no answer.
 *
 * Generic: it knows an attempt, a stage name and this tab's key, and no simulation or vendor.
 */

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  CALL_PLACE_ENDPOINT,
  CALL_PLACE_REQUEST_TIMEOUT_MS,
  callPlaceDelayMs,
  readCallPlaceReply,
  viewAfterNoAnswer,
  viewAfterRefusal,
  viewAfterReply,
  type CallPlaceReply,
  type CallPlaceView,
} from "@/lib/call-place";

export type CallPlaceOptions = {
  attemptId: string;
  /** The call stage the place is for. */
  stage: string;
};

export type CallPlace = {
  /** Where the page stands with the line. */
  view: CallPlaceView;
  /** The Join click: claims a place and keeps asking. Nothing while already asking. */
  join: () => void;
  /** Gives the place back and stops asking (the call ended, or the student left the line). */
  leave: () => void;
};

const JSON_HEADERS = { "Content-Type": "application/json" };

/** This tab's key: made once per page load, kept in memory (a reload is a new key). Not a secret. */
let pageHolder: string | null = null;

function callPlaceHolder(): string {
  if (!pageHolder) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    pageHolder = Array.from(bytes, (byte: number): string => byte.toString(16).padStart(2, "0")).join("");
  }
  return pageHolder;
}

/**
 * Holds the page's place in the waiting line for live calls.
 * @param options - The student's attempt and the call stage
 * @returns The view, and join and leave
 */
export function useCallPlace({ attemptId, stage }: CallPlaceOptions): CallPlace {
  const [view, setView] = useState<CallPlaceView>({ status: "idle" });

  /** The view the timers and answers read (the state above is for rendering). */
  const viewRef = useRef<CallPlaceView>({ status: "idle" });
  const sessionRef = useRef({ attemptId, stage });
  sessionRef.current = { attemptId, stage };
  const timerRef = useRef<number | null>(null);
  /** The request in flight, if any: never two at once. */
  const inFlightRef = useRef<AbortController | null>(null);
  /** Bumped by leave and by unmount, so an answer that comes after them is ignored. */
  const runRef = useRef(0);
  /** A claim has gone out and the place has not been given back since. */
  const mayHoldPlaceRef = useRef(false);
  /** ask, for the timer (which is set up before ask exists). */
  const askRef = useRef<(isJoin: boolean) => Promise<void>>(async (): Promise<void> => undefined);

  const show = useCallback((next: CallPlaceView): void => {
    viewRef.current = next;
    setView(next);
  }, []);

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  /** Gives the place back, if a claim went out. keepalive lets it finish while the page closes. */
  const giveBack = useCallback((): void => {
    if (!mayHoldPlaceRef.current) {
      return;
    }
    mayHoldPlaceRef.current = false;
    void fetch(CALL_PLACE_ENDPOINT, {
      method: "DELETE",
      headers: JSON_HEADERS,
      body: JSON.stringify({ holder: callPlaceHolder() }),
      keepalive: true,
    }).catch((): void => undefined);
  }, []);

  /** Stops asking and gives the place back; an answer still on its way is ignored. */
  const stop = useCallback((): void => {
    runRef.current += 1;
    clearTimer();
    inFlightRef.current?.abort();
    inFlightRef.current = null;
    giveBack();
  }, [clearTimer, giveBack]);

  /** One request: the claim at Join, a poll while in line, a beat during the call. */
  const ask = useCallback(
    async (isJoin: boolean): Promise<void> => {
      if (inFlightRef.current) {
        return;
      }
      const run = runRef.current;
      const controller = new AbortController();
      inFlightRef.current = controller;
      const timeout = window.setTimeout((): void => controller.abort(), CALL_PLACE_REQUEST_TIMEOUT_MS);
      // During a call the page always counts as there; in line, only while the tab is in front.
      const isReady = viewRef.current.status === "active" || document.visibilityState === "visible";

      let answer: CallPlaceReply | "refused" | null = null;
      /** The server's sentence when it refuses a Join for being one too many (429). */
      let refusedMessage: string | undefined;
      try {
        mayHoldPlaceRef.current = true;
        const response = await fetch(CALL_PLACE_ENDPOINT, {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({ ...sessionRef.current, holder: callPlaceHolder(), isReady, isJoin }),
          signal: controller.signal,
        });
        if (response.ok) {
          answer = readCallPlaceReply(await response.json().catch((): null => null));
        } else if (response.status === 429) {
          // Too many requests. At Join the student is told, in the server's words. A check
          // while in line or in a call counts as no answer: it never costs a turn or a call.
          if (viewRef.current.status === "joining") {
            const body = (await response.json().catch((): null => null)) as { error?: unknown } | null;
            refusedMessage = typeof body?.error === "string" && body.error ? body.error : undefined;
            answer = "refused";
          }
        } else if (response.status >= 400 && response.status < 500) {
          answer = "refused";
        }
      } catch {
        // No network, or the request timed out: no answer.
        answer = null;
      } finally {
        window.clearTimeout(timeout);
        if (inFlightRef.current === controller) {
          inFlightRef.current = null;
        }
      }
      if (run !== runRef.current) {
        return;
      }

      const next =
        answer === null
          ? viewAfterNoAnswer(viewRef.current)
          : answer === "refused"
            ? viewAfterRefusal(viewRef.current, refusedMessage)
            : viewAfterReply(viewRef.current, answer);
      show(next);
      if (next.status === "lost" || next.status === "failed") {
        // Nothing more to ask. A row the claim may have left behind is given back.
        stop();
        return;
      }
      clearTimer();
      timerRef.current = window.setTimeout((): void => {
        timerRef.current = null;
        void askRef.current(false);
      }, callPlaceDelayMs(next));
    },
    [clearTimer, show, stop]
  );
  askRef.current = ask;

  const join = useCallback((): void => {
    const status = viewRef.current.status;
    if (status !== "idle" && status !== "failed") {
      return;
    }
    show({ status: "joining" });
    void ask(true);
  }, [ask, show]);

  const leave = useCallback((): void => {
    stop();
    if (viewRef.current.status !== "idle") {
      show({ status: "idle" });
    }
  }, [show, stop]);

  // The tab came back in front while in line: ask at once (a place is only given then).
  useEffect(() => {
    const handleVisibilityChange = (): void => {
      const status = viewRef.current.status;
      if (document.visibilityState === "visible" && (status === "waiting" || status === "elsewhere")) {
        clearTimer();
        void ask(false);
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return (): void => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [ask, clearTimer]);

  // The page is closed or left: the place goes back at once (a goodbye that doesn't arrive
  // is covered by the server freeing a place it no longer hears from).
  useEffect(() => {
    window.addEventListener("pagehide", giveBack);
    return (): void => window.removeEventListener("pagehide", giveBack);
  }, [giveBack]);

  // Unmounted: stop asking and give the place back. React's strict mode (development)
  // runs this once right after mounting, when nothing has been claimed yet.
  const stopRef = useRef(stop);
  stopRef.current = stop;
  useEffect(() => {
    return (): void => stopRef.current();
  }, []);

  return { view, join, leave };
}
