/**
 * call-place-hook.test.ts
 * A page's place in the waiting line for live calls: hooks/useCallPlace.ts and the pure
 * rules and words it uses (lib/call-place.ts). The hook claims a place at Join, polls
 * every 5 s while in line and beats every 15 s in a call, with one request at a time;
 * tells the server whether the tab is in front (a place is only given then) and asks at
 * once when it comes back; gives the place back on leave, when the page closes and when it
 * unmounts; and treats only a clear answer from the server as the end of a call. The words
 * the waiting screen shows are checked letter for letter.
 * React's hooks are a small synchronous stand-in (as in tests/tempo-call-session-hook.test.ts);
 * timers are fake; fetch, document and window are stand-ins. Nothing leaves the machine.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCallPlace, type CallPlace } from "@/hooks/useCallPlace";
import {
  CALL_PLACE_BEAT_SECONDS,
  CALL_PLACE_ENDED_MESSAGE,
  CALL_PLACE_FAILED_MESSAGE,
  CALL_PLACE_POLL_SECONDS,
  CALL_PLACE_REQUEST_TIMEOUT_MS,
  callPlaceDelayMs,
  callWaitingRoomCopy,
  isCallPlaceHolder,
  isInCallLine,
  readCallPlaceReply,
  viewAfterNoAnswer,
  viewAfterRefusal,
  viewAfterReply,
  type CallPlaceView,
} from "@/lib/call-place";

// ── A one-component stand-in for React's hooks ───

const hooks = vi.hoisted(() => ({
  values: [] as unknown[],
  cleanups: [] as Array<(() => void) | undefined>,
  deps: [] as Array<unknown[] | undefined>,
  index: 0,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  /**
   * An effect runs, after its previous cleanup, on the first render and whenever its deps
   * changed, as React does. useCallback below returns a new function each render, so an
   * effect that depends on one re-runs every render (the hook must not mind that).
   */
  const runEffect = (effect: () => unknown, deps?: unknown[]): void => {
    const slot = hooks.index++;
    const previous = hooks.deps[slot];
    if (deps && previous && deps.length === previous.length && deps.every((dep, i) => Object.is(dep, previous[i]))) {
      return;
    }
    hooks.deps[slot] = deps;
    hooks.cleanups[slot]?.();
    const cleanup = effect();
    hooks.cleanups[slot] = typeof cleanup === "function" ? (cleanup as () => void) : undefined;
  };
  return {
    ...actual,
    useState: (initial: unknown) => {
      const slot = hooks.index++;
      if (!(slot in hooks.values)) {
        hooks.values[slot] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      const set = (update: unknown): void => {
        hooks.values[slot] = typeof update === "function" ? (update as (prev: unknown) => unknown)(hooks.values[slot]) : update;
      };
      return [hooks.values[slot], set];
    },
    useRef: (initial: unknown) => {
      const slot = hooks.index++;
      if (!(slot in hooks.values)) {
        hooks.values[slot] = { current: initial };
      }
      return hooks.values[slot];
    },
    useCallback: (fn: unknown) => fn,
    useEffect: runEffect,
  };
});

// ── The page: document, window and fetch ───

type Listener = () => void;

/** A minimal event target: the listeners the hook added, by event name. */
function listeners(): { add: (name: string, fn: Listener) => void; remove: (name: string, fn: Listener) => void; fire: (name: string) => void; count: (name: string) => number } {
  const byName = new Map<string, Listener[]>();
  return {
    add: (name, fn) => {
      byName.set(name, [...(byName.get(name) ?? []), fn]);
    },
    remove: (name, fn) => {
      byName.set(name, (byName.get(name) ?? []).filter((listener) => listener !== fn));
    },
    fire: (name) => (byName.get(name) ?? []).slice().forEach((listener) => listener()),
    count: (name) => (byName.get(name) ?? []).length,
  };
}

let documentEvents = listeners();
let windowEvents = listeners();
const page = { visibilityState: "visible" as "visible" | "hidden" };

type Sent = { method: string; body: Record<string, unknown>; isKeepalive: boolean };
type Answer = (signal: AbortSignal | undefined) => Promise<Response>;

let sent: Sent[] = [];
/** The answers the next claims get, in order; when it runs out, the last one given repeats. */
let answers: Answer[] = [];
let lastAnswer: Answer;

const json = (status: number, body: unknown): Answer => async () =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const ACTIVE = json(200, { status: "active" });
const waiting = (position: number): Answer => json(200, { status: "waiting", position });
const ELSEWHERE = json(200, { status: "elsewhere" });
const NO_NETWORK: Answer = async () => {
  throw new TypeError("Failed to fetch");
};
/** A request that never answers, until it is aborted. */
const HANGS: Answer = (signal) =>
  new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
  });

const fetchMock = vi.fn(async (_url: string, init: RequestInit): Promise<Response> => {
  sent.push({
    method: String(init.method),
    body: JSON.parse(String(init.body)) as Record<string, unknown>,
    isKeepalive: init.keepalive === true,
  });
  if (init.method === "DELETE") {
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }
  const answer = answers.shift() ?? lastAnswer;
  lastAnswer = answer;
  return answer(init.signal ?? undefined);
});

const claims = (): Sent[] => sent.filter((request) => request.method === "POST");
const goodbyes = (): Sent[] => sent.filter((request) => request.method === "DELETE");

/** One render of the hook (state, refs and effects persist between renders). */
function render(): CallPlace {
  hooks.index = 0;
  return useCallPlace({ attemptId: "attempt-1", stage: "discovery" });
}

/** Lets answers arrive and time pass. */
async function advance(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/** Unmounts: every effect's cleanup runs. */
function unmount(): void {
  hooks.cleanups.forEach((cleanup) => cleanup?.());
  hooks.cleanups = [];
  hooks.deps = [];
}

/** Mounts the hook and presses Join; the first claim's answer has arrived. */
async function join(...next: Answer[]): Promise<void> {
  answers = next;
  render().join();
  await advance();
}

const POLL_MS = CALL_PLACE_POLL_SECONDS * 1000;
const BEAT_MS = CALL_PLACE_BEAT_SECONDS * 1000;

beforeEach(() => {
  vi.useFakeTimers();
  hooks.values = [];
  hooks.cleanups = [];
  hooks.deps = [];
  sent = [];
  answers = [];
  lastAnswer = ACTIVE;
  fetchMock.mockClear();
  documentEvents = listeners();
  windowEvents = listeners();
  page.visibilityState = "visible";
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("document", {
    get visibilityState(): string {
      return page.visibilityState;
    },
    addEventListener: (name: string, fn: Listener): void => documentEvents.add(name, fn),
    removeEventListener: (name: string, fn: Listener): void => documentEvents.remove(name, fn),
  });
  vi.stubGlobal("window", {
    setTimeout: (fn: () => void, ms?: number): unknown => setTimeout(fn, ms),
    clearTimeout: (id: unknown): void => clearTimeout(id as ReturnType<typeof setTimeout>),
    addEventListener: (name: string, fn: Listener): void => windowEvents.add(name, fn),
    removeEventListener: (name: string, fn: Listener): void => windowEvents.remove(name, fn),
  });
});

afterEach(async () => {
  unmount();
  // A request the unmount aborted finishes before the page's stand-ins go away.
  await advance();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ── The hook ───

describe("useCallPlace: Join, the line and the call", () => {
  it("asks nothing until Join", async () => {
    expect(render().view).toEqual({ status: "idle" });
    await advance(60_000);
    expect(sent).toEqual([]);
  });

  it("Join claims a place with the attempt, the stage, this tab's key, the tab in front and isJoin", async () => {
    answers = [HANGS];
    render().join();
    expect(render().view).toEqual({ status: "joining" });
    expect(claims()).toHaveLength(1);
    const body = claims()[0]?.body ?? {};
    expect(body).toEqual({ attemptId: "attempt-1", stage: "discovery", holder: body.holder, isReady: true, isJoin: true });
    expect(isCallPlaceHolder(body.holder)).toBe(true);
    // Joining again while the claim is out does nothing.
    render().join();
    expect(claims()).toHaveLength(1);
  });

  it("a place at once: the view is active, and the page beats every 15 s with the same key", async () => {
    await join(ACTIVE);
    expect(render().view).toEqual({ status: "active" });

    await advance(POLL_MS);
    expect(claims()).toHaveLength(1);
    await advance(BEAT_MS - POLL_MS);
    expect(claims()).toHaveLength(2);
    await advance(BEAT_MS * 2);
    expect(claims()).toHaveLength(4);
    for (const beat of claims().slice(1)) {
      expect(beat.body).toMatchObject({ isJoin: false, isReady: true, holder: claims()[0]?.body.holder });
    }
    expect(goodbyes()).toEqual([]);
  });

  it("in line: the number is shown, the page asks every 5 s, and it enters by itself when the answer is active", async () => {
    await join(waiting(3), waiting(2), waiting(1), ACTIVE);
    expect(render().view).toEqual({ status: "waiting", position: 3, isUnreachable: false });

    await advance(POLL_MS - 1);
    expect(claims()).toHaveLength(1);
    await advance(1);
    expect(render().view).toEqual({ status: "waiting", position: 2, isUnreachable: false });
    await advance(POLL_MS);
    expect(render().view).toEqual({ status: "waiting", position: 1, isUnreachable: false });
    await advance(POLL_MS);
    expect(render().view).toEqual({ status: "active" });
    expect(claims().map((request) => request.body.isJoin)).toEqual([true, false, false, false]);
  });

  it("another tab or device: the view says so and the page keeps checking by itself", async () => {
    await join(ELSEWHERE, ELSEWHERE, ACTIVE);
    expect(render().view).toEqual({ status: "elsewhere" });
    await advance(POLL_MS);
    expect(render().view).toEqual({ status: "elsewhere" });
    await advance(POLL_MS);
    expect(render().view).toEqual({ status: "active" });
  });
});

describe("useCallPlace: the tab in front", () => {
  it("a waiting page in a background tab says it is not ready; back in front it asks at once", async () => {
    await join(waiting(1));
    page.visibilityState = "hidden";
    documentEvents.fire("visibilitychange");
    await advance();
    // Going to the background sends nothing extra; the next poll carries it.
    expect(claims()).toHaveLength(1);
    await advance(POLL_MS);
    expect(claims()[1]?.body.isReady).toBe(false);

    await advance(2_000);
    page.visibilityState = "visible";
    documentEvents.fire("visibilitychange");
    await advance();
    expect(claims()).toHaveLength(3);
    expect(claims()[2]?.body).toMatchObject({ isReady: true, isJoin: false });
    // The timer starts again from that request.
    await advance(POLL_MS - 1);
    expect(claims()).toHaveLength(3);
    await advance(1);
    expect(claims()).toHaveLength(4);
  });

  it("during a call the page always counts as there, and coming back in front sends nothing extra", async () => {
    await join(ACTIVE);
    page.visibilityState = "hidden";
    await advance(BEAT_MS);
    expect(claims()[1]?.body.isReady).toBe(true);
    page.visibilityState = "visible";
    documentEvents.fire("visibilitychange");
    await advance();
    expect(claims()).toHaveLength(2);
  });

  it("the listeners are the hook's own, once each, and are gone after unmount", async () => {
    render();
    render();
    expect(documentEvents.count("visibilitychange")).toBe(1);
    expect(windowEvents.count("pagehide")).toBe(1);
    unmount();
    expect(documentEvents.count("visibilitychange")).toBe(0);
    expect(windowEvents.count("pagehide")).toBe(0);
  });
});

describe("useCallPlace: giving the place back", () => {
  it("leave: one goodbye with this tab's key that outlives the page, no more asking, and the view is idle", async () => {
    await join(waiting(2));
    render().leave();
    expect(render().view).toEqual({ status: "idle" });
    expect(goodbyes()).toEqual([{ method: "DELETE", body: { holder: claims()[0]?.body.holder }, isKeepalive: true }]);
    await advance(60_000);
    expect(claims()).toHaveLength(1);
    // Leaving again gives nothing back twice.
    render().leave();
    expect(goodbyes()).toHaveLength(1);
  });

  it("leave before any Join sends nothing", () => {
    render().leave();
    expect(sent).toEqual([]);
  });

  it("the page is closed (pagehide), in a call or in line: the place goes back at once", async () => {
    await join(ACTIVE);
    windowEvents.fire("pagehide");
    expect(goodbyes()).toHaveLength(1);
    expect(goodbyes()[0]?.isKeepalive).toBe(true);
    // Before any claim there is nothing to give back.
    unmount();
    sent = [];
    hooks.values = [];
    render();
    windowEvents.fire("pagehide");
    expect(sent).toEqual([]);
  });

  it("unmounted: the place goes back and nothing more is asked", async () => {
    await join(waiting(1));
    unmount();
    expect(goodbyes()).toHaveLength(1);
    await advance(60_000);
    expect(claims()).toHaveLength(1);
  });

  it("an answer that arrives after leaving is ignored", async () => {
    let answer: (response: Response) => void = () => undefined;
    answers = [() => new Promise<Response>((resolve) => (answer = resolve))];
    render().join();
    render().leave();
    answer(new Response(JSON.stringify({ status: "active" }), { status: 200 }));
    await advance(60_000);
    expect(render().view).toEqual({ status: "idle" });
    expect(claims()).toHaveLength(1);
  });

  it("Join again after leaving starts a new claim", async () => {
    await join(waiting(1));
    render().leave();
    await join(ACTIVE);
    expect(render().view).toEqual({ status: "active" });
    expect(claims().map((request) => request.body.isJoin)).toEqual([true, true]);
  });
});

describe("useCallPlace: when the line cannot be reached", () => {
  it.each<[string, Answer]>([
    ["no network", NO_NETWORK],
    ["a server error", json(500, { error: "Could not check the call line." })],
    ["an answer that isn't one", json(200, { status: "queued" })],
  ])("the first check gets %s: failed, nothing left behind, no more asking; Join works again", async (_name, answer) => {
    await join(answer);
    expect(render().view).toEqual({ status: "failed" });
    // A claim the server may have taken after all is given back.
    expect(goodbyes()).toHaveLength(1);
    await advance(60_000);
    expect(claims()).toHaveLength(1);

    await join(ACTIVE);
    expect(render().view).toEqual({ status: "active" });
  });

  it("the first check is refused outright (signed out, not the student's attempt): failed", async () => {
    await join(json(404, { error: "Attempt not found." }));
    expect(render().view).toEqual({ status: "failed" });
  });

  it("one Join too many (429): failed, with the server's own sentence for the lobby", async () => {
    await join(json(429, { error: "You've done this a lot in the last hour. Please try again in a little while.", retryAfterSeconds: 600 }));
    expect(render().view).toEqual({ status: "failed", message: "You've done this a lot in the last hour. Please try again in a little while." });
    expect(goodbyes()).toHaveLength(1);
    await advance(60_000);
    expect(claims()).toHaveLength(1);
  });

  it("a 429 with no readable sentence at Join: failed, with no message (the lobby shows its own)", async () => {
    await join(json(429, {}));
    expect(render().view).toEqual({ status: "failed" });
  });

  it("a 429 on a later check never costs a turn in line or a call: it counts as no answer", async () => {
    const tooFast = json(429, { error: "You're going a bit fast. Please wait a moment and try again.", retryAfterSeconds: 20 });
    await join(waiting(2), tooFast, waiting(2), ACTIVE, tooFast, ACTIVE);
    await advance(POLL_MS);
    expect(render().view).toEqual({ status: "waiting", position: 2, isUnreachable: true });
    await advance(POLL_MS * 2);
    expect(render().view).toEqual({ status: "active" });
    await advance(BEAT_MS);
    // Refused during the call: the call carries on and the next beat is sent as usual.
    expect(render().view).toEqual({ status: "active" });
    await advance(BEAT_MS);
    expect(render().view).toEqual({ status: "active" });
    expect(goodbyes()).toEqual([]);
  });

  it("the first check never answers: dropped after 10 s, then failed", async () => {
    answers = [HANGS];
    render().join();
    await advance(CALL_PLACE_REQUEST_TIMEOUT_MS - 1);
    expect(render().view).toEqual({ status: "joining" });
    await advance(1);
    expect(render().view).toEqual({ status: "failed" });
  });

  it("in line: the screen says the line can't be reached, keeps asking, and recovers", async () => {
    await join(waiting(4), NO_NETWORK, json(500, {}), waiting(3));
    await advance(POLL_MS);
    expect(render().view).toEqual({ status: "waiting", position: 4, isUnreachable: true });
    await advance(POLL_MS);
    expect(render().view).toEqual({ status: "waiting", position: 4, isUnreachable: true });
    await advance(POLL_MS);
    expect(render().view).toEqual({ status: "waiting", position: 3, isUnreachable: false });
    expect(goodbyes()).toEqual([]);
  });

  it("in a call: a beat that gets no answer changes nothing, however many fail", async () => {
    await join(ACTIVE, NO_NETWORK, json(502, {}), HANGS, ACTIVE);
    await advance(BEAT_MS * 2);
    expect(render().view).toEqual({ status: "active" });
    // The third beat hangs: it is dropped after 10 s and the call still carries on.
    await advance(BEAT_MS + CALL_PLACE_REQUEST_TIMEOUT_MS);
    expect(render().view).toEqual({ status: "active" });
    await advance(BEAT_MS);
    expect(claims()).toHaveLength(5);
    expect(render().view).toEqual({ status: "active" });
    expect(goodbyes()).toEqual([]);
  });

  it.each<[string, Answer]>([
    ["back in line", waiting(2)],
    ["another tab took the place over", ELSEWHERE],
    ["refused outright", json(401, { error: "Unauthorized" })],
  ])("in a call, the server answers clearly that the place is gone (%s): lost, given back, no more asking", async (_name, answer) => {
    await join(ACTIVE, answer);
    await advance(BEAT_MS);
    expect(render().view).toEqual({ status: "lost" });
    expect(goodbyes()).toHaveLength(1);
    await advance(60_000);
    expect(claims()).toHaveLength(2);
    // The stage ends the call and leaves: back to idle.
    render().leave();
    expect(render().view).toEqual({ status: "idle" });
    expect(goodbyes()).toHaveLength(1);
  });

  it("never two requests at once: while one is out, the timer and the tab coming back send nothing", async () => {
    await join(waiting(1), HANGS, waiting(1));
    await advance(POLL_MS);
    expect(claims()).toHaveLength(2);
    documentEvents.fire("visibilitychange");
    await advance(POLL_MS);
    expect(claims()).toHaveLength(2);
    // Dropped at 10 s; the next request goes a poll later.
    await advance(CALL_PLACE_REQUEST_TIMEOUT_MS - POLL_MS);
    expect(render().view).toEqual({ status: "waiting", position: 1, isUnreachable: true });
    await advance(POLL_MS);
    expect(claims()).toHaveLength(3);
  });
});

// ── The pure rules ───

describe("lib/call-place.ts: the answer and the view", () => {
  it("reads the three answers and nothing else", () => {
    expect(readCallPlaceReply({ status: "active" })).toEqual({ status: "active" });
    expect(readCallPlaceReply({ status: "elsewhere", position: 9 })).toEqual({ status: "elsewhere" });
    expect(readCallPlaceReply({ status: "waiting", position: 4 })).toEqual({ status: "waiting", position: 4 });
    for (const bad of [null, "active", [], {}, { status: "waiting" }, { status: "waiting", position: 0 }, { status: "waiting", position: 1.5 }, { status: "refused" }]) {
      expect(readCallPlaceReply(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("a tab's key is 16 to 64 letters, digits or dashes", () => {
    expect(isCallPlaceHolder("0123456789abcdef")).toBe(true);
    expect(isCallPlaceHolder("0a1b2c3d-1111-4222-8333-444455556666")).toBe(true);
    for (const bad of ["0123456789abcde", "a".repeat(65), "0123456789abcdef!", "", 1234567890123456, null, undefined]) {
      expect(isCallPlaceHolder(bad), String(bad)).toBe(false);
    }
  });

  it("only a clear answer other than active ends a call; no answer never does", () => {
    const inCall: CallPlaceView = { status: "active" };
    expect(viewAfterReply(inCall, { status: "active" })).toEqual({ status: "active" });
    expect(viewAfterReply(inCall, { status: "waiting", position: 1 })).toEqual({ status: "lost" });
    expect(viewAfterReply(inCall, { status: "elsewhere" })).toEqual({ status: "lost" });
    expect(viewAfterNoAnswer(inCall)).toEqual({ status: "active" });
    expect(viewAfterRefusal(inCall)).toEqual({ status: "lost" });
    expect(viewAfterRefusal({ status: "joining" })).toEqual({ status: "failed" });
    expect(viewAfterRefusal({ status: "joining" }, "Please wait.")).toEqual({ status: "failed", message: "Please wait." });
    expect(viewAfterRefusal(inCall, "Please wait.")).toEqual({ status: "lost" });
    expect(viewAfterRefusal({ status: "waiting", position: 2, isUnreachable: false })).toEqual({ status: "failed" });
    expect(viewAfterNoAnswer({ status: "elsewhere" })).toEqual({ status: "elsewhere" });
  });

  it("the page beats every 15 s in a call and polls every 5 s otherwise; the waiting screen shows from Join until the call screen", () => {
    expect(callPlaceDelayMs({ status: "active" })).toBe(15_000);
    expect(callPlaceDelayMs({ status: "waiting", position: 1, isUnreachable: false })).toBe(5_000);
    expect(callPlaceDelayMs({ status: "elsewhere" })).toBe(5_000);
    const shown = (["idle", "joining", "elsewhere", "active", "lost", "failed"] as const).filter((status) => isInCallLine({ status }));
    expect(shown).toEqual(["joining", "elsewhere", "active"]);
    expect(isInCallLine({ status: "waiting", position: 1, isUnreachable: false })).toBe(true);
  });
});

describe("lib/call-place.ts: the exact words a student sees", () => {
  it("first in line", () => {
    expect(callWaitingRoomCopy({ status: "waiting", position: 1, isUnreachable: false })).toEqual({
      heading: "You're in line for your call",
      line: "All call lines are busy. You're next.",
      note: "Keep this tab open and in front. Your call starts by itself when it's your turn.",
      button: "Leave the line",
    });
  });

  it("further back, with the number", () => {
    expect(callWaitingRoomCopy({ status: "waiting", position: 7, isUnreachable: false }).line).toBe(
      "All call lines are busy. You are number 7 in line."
    );
  });

  it("the line can't be reached: that takes the number's place; the rest stays", () => {
    expect(callWaitingRoomCopy({ status: "waiting", position: 7, isUnreachable: true })).toEqual({
      heading: "You're in line for your call",
      line: "We can't reach the call line. Trying again…",
      note: "Keep this tab open and in front. Your call starts by itself when it's your turn.",
      button: "Leave the line",
    });
  });

  it("another tab or device", () => {
    expect(callWaitingRoomCopy({ status: "elsewhere" })).toEqual({
      heading: "You already have a call open",
      line: "You're in a call, or in line for one, in another tab or on another device. Finish or close it there. This page checks again by itself.",
      note: null,
      button: "Back to the lobby",
    });
  });

  it("while the first check runs: one line, no heading and no button", () => {
    const checking = { heading: null, line: "Checking the call line…", note: null, button: null };
    expect(callWaitingRoomCopy({ status: "joining" })).toEqual(checking);
    expect(callWaitingRoomCopy({ status: "active" })).toEqual(checking);
  });

  it("the two lines shown in the lobby", () => {
    expect(CALL_PLACE_FAILED_MESSAGE).toBe("We couldn't check the call line. Please try again.");
    expect(CALL_PLACE_ENDED_MESSAGE).toBe("Your place in the call line has ended. Please join again.");
  });
});
