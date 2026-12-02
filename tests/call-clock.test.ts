/**
 * call-clock.test.ts
 * The live call's clock rules (lib/call-clock.ts), shared by the live Dana and Dr. Kim
 * calls (hooks/useSimulationVoiceSession.ts) and the /tester/ai-call page: the call time
 * and the Silence readout, the time marks (wrap-up start, final stretch, time up), the
 * two silent turns (the check-in, then afterCheckIn), the start request's localTime, the
 * mm:ss readout, the speech pause (a speech start with no words pauses Silence and never
 * resets it; pauses don't stack; muting ends one), the quiet gap after a speech start or
 * end (the silent turns and mute reminder wait; time marks don't), a failed silent turn not counting,
 * the mute reminder (muted time counts as silence; the reminder once per muted stretch;
 * unmuting resets nothing else), and the end-of-speech fallback's estimate
 * (speechFallbackMs). Pure functions: every rule
 * takes the time as a number, so nothing here needs a browser or a timer.
 */

import { describe, expect, it } from "vitest";
import { CALL_PERSONAS, CALL_TIMINGS } from "@/lib/call-config";
import {
  CLOCK_TICK_MS,
  SPEECH_FALLBACK_BASE_MS,
  SPEECH_FALLBACK_MAX_MS,
  SPEECH_FALLBACK_MIN_MS,
  SPEECH_FALLBACK_PER_WORD_MS,
  TIME_MARKS,
  USER_SPEECH_DROPPED_MS,
  WEEKDAY_NAMES,
  callSecondsAt,
  clockAfterMicMuted,
  clockAfterMicUnmuted,
  clockAfterMutedTurnFailed,
  clockAfterReplyFinished,
  clockAfterSilencePaused,
  clockAfterSilenceResumed,
  clockAfterSpeechEvent,
  clockAfterSilentTurnFailed,
  clockAfterTurnSent,
  dueMutedReminder,
  dueSilenceTurn,
  dueTimeMark,
  emptyCallClock,
  endCallClock,
  formatClock,
  isStudentsTurn,
  localTimeAt,
  mutedSecondsAt,
  silenceSecondsAt,
  speechFallbackMs,
  startCallClock,
  timeMarksReached,
  type CallClock,
} from "@/lib/call-clock";

const TIMINGS = CALL_TIMINGS.tempo_discovery;
/** Any start time: the rules only use differences. */
const T0 = 1_700_000_000_000;
const at = (seconds: number): number => T0 + seconds * 1000;

/** A call that started at T0 and whose opening reply finished at `repliedAt` seconds. */
function openedClock(repliedAt = 0): CallClock {
  const sent = clockAfterTurnSent(emptyCallClock(), T0, "start", TIMINGS);
  return clockAfterReplyFinished(sent, at(repliedAt));
}

describe("constants", () => {
  it("the timers and the time marks in call-time order", () => {
    expect(CLOCK_TICK_MS).toBe(250);
    expect([SPEECH_FALLBACK_BASE_MS, SPEECH_FALLBACK_PER_WORD_MS, SPEECH_FALLBACK_MIN_MS, SPEECH_FALLBACK_MAX_MS]).toEqual([
      2_000, 400, 3_000, 30_000,
    ]);
    expect(USER_SPEECH_DROPPED_MS).toBe(30_000);
    expect([...TIME_MARKS]).toEqual(["wrapUpStart", "finalStretch", "callLength"]);
    for (const persona of CALL_PERSONAS) {
      const timings = CALL_TIMINGS[persona];
      expect(timings.wrapUpStart < timings.finalStretch && timings.finalStretch < timings.callLength, persona).toBe(true);
      expect(timings.callLength < timings.backstop, persona).toBe(true);
    }
  });
});

describe("speechFallbackMs: the end-of-speech fallback, 2 s + 0.4 s per word, 3 s to 30 s", () => {
  it.each([
    ["no words: the 3 s floor", "", 3_000],
    ["only whitespace: no words", "  \n\t ", 3_000],
    ["one word (2.4 s): the 3 s floor", "Okay.", 3_000],
    ["two words: exactly 2.8 s, still the floor", "Okay, bye.", 3_000],
    ["three words: 3.2 s", "Thanks, bye now.", 3_200],
    ["extra whitespace between words counts once", "  Thanks,\n  bye   now. ", 3_200],
    ["ten words: 6 s", "one two three four five six seven eight nine ten", 6_000],
    ["70 words: exactly 30 s", Array(70).fill("word").join(" "), 30_000],
    ["100 words: the 30 s cap", Array(100).fill("word").join(" "), 30_000],
  ])("%s", (_name, text, expected) => {
    expect(speechFallbackMs(text)).toBe(expected);
  });
});

describe("call time and Silence", () => {
  it("an empty clock: stopped at 00:00, nothing due", () => {
    const clock = emptyCallClock();
    expect(clock).toEqual({
      startedAt: null,
      endedAt: null,
      offsetSeconds: 0,
      silenceSince: null,
      silencePausedAt: null,
      lastSpeechEventAt: null,
      silenceTurnsSent: 0,
      timeMarksDone: 0,
      mutedSince: null,
      isMutedReminderSent: false,
    });
    expect(callSecondsAt(clock, at(50))).toBe(0);
    expect(silenceSecondsAt(clock, at(50))).toBe(0);
    expect(isStudentsTurn(clock, false)).toBe(false);
    expect(dueTimeMark(clock, at(5000), TIMINGS, false)).toBeNull();
    expect(dueSilenceTurn(clock, at(5000), TIMINGS, false)).toBeNull();
  });

  it("startCallClock starts once; Silence counts from the start", () => {
    const started = startCallClock(emptyCallClock(), T0);
    expect(started.startedAt).toBe(T0);
    expect(started.silenceSince).toBe(T0);
    expect(startCallClock(started, at(30))).toBe(started);
  });

  it("the call time: whole seconds, plus the offsets, frozen when the call ends", () => {
    const started = startCallClock(emptyCallClock(), T0);
    expect(callSecondsAt(started, at(0))).toBe(0);
    expect(callSecondsAt(started, T0 + 1999)).toBe(1);
    expect(callSecondsAt(started, at(65))).toBe(65);
    expect(callSecondsAt({ ...started, offsetSeconds: 30 }, at(65))).toBe(95);
    // A clock read before its start never goes below 0.
    expect(callSecondsAt(started, T0 - 5000)).toBe(0);
    const ended = endCallClock(started, at(100));
    expect(callSecondsAt(ended, at(500))).toBe(100);
    // Ending twice keeps the first end.
    expect(endCallClock(ended, at(200))).toBe(ended);
  });

  it("Silence: 0 on the persona's turn, counting from the reply's end, frozen at the end", () => {
    const sent = clockAfterTurnSent(emptyCallClock(), T0, "start", TIMINGS);
    // The persona's turn (the opening is being spoken).
    expect(sent.silenceSince).toBeNull();
    expect(silenceSecondsAt(sent, at(4))).toBe(0);
    const replied = clockAfterReplyFinished(sent, at(4));
    expect(silenceSecondsAt(replied, at(4))).toBe(0);
    expect(silenceSecondsAt(replied, T0 + 15_900)).toBe(11);
    const ended = endCallClock(replied, at(10));
    expect(silenceSecondsAt(ended, at(60))).toBe(6);
  });

  it("clockAfterReplyFinished: no change before the start or after the end", () => {
    const empty = emptyCallClock();
    expect(clockAfterReplyFinished(empty, at(3))).toBe(empty);
    const ended = endCallClock(openedClock(), at(10));
    expect(clockAfterReplyFinished(ended, at(20))).toBe(ended);
  });
});

describe("turns sent", () => {
  it("any turn starts the call if needed and holds Silence until its reply finishes", () => {
    for (const via of ["start", "spoken", "typed", "silence", "timeMark"] as const) {
      const sent = clockAfterTurnSent(emptyCallClock(), T0, via, TIMINGS);
      expect(sent.startedAt, via).toBe(T0);
      expect(sent.silenceSince, via).toBeNull();
      expect(isStudentsTurn(sent, false), via).toBe(false);
    }
  });

  it("silent turns move on (check-in, afterCheckIn, then none); the student's turn re-arms them; a time mark leaves them", () => {
    let clock = openedClock();
    clock = clockAfterTurnSent(clock, at(20), "silence", TIMINGS);
    expect(clock.silenceTurnsSent).toBe(1);
    clock = clockAfterTurnSent(clockAfterReplyFinished(clock, at(23)), at(33), "silence", TIMINGS);
    expect(clock.silenceTurnsSent).toBe(2);
    clock = clockAfterTurnSent(clock, at(60), "silence", TIMINGS);
    expect(clock.silenceTurnsSent).toBe(2);
    expect(clockAfterTurnSent(clock, at(70), "timeMark", TIMINGS).silenceTurnsSent).toBe(2);
    expect(clockAfterTurnSent(clock, at(70), "spoken", TIMINGS).silenceTurnsSent).toBe(0);
    expect(clockAfterTurnSent(clock, at(70), "typed", TIMINGS).silenceTurnsSent).toBe(0);
  });

  it("a time-mark or student turn marks every time mark reached so far as done; a silent turn doesn't", () => {
    const clock = openedClock();
    expect(clockAfterTurnSent(clock, at(850), "spoken", TIMINGS).timeMarksDone).toBe(2);
    expect(clockAfterTurnSent(clock, at(850), "timeMark", TIMINGS).timeMarksDone).toBe(2);
    expect(clockAfterTurnSent(clock, at(850), "silence", TIMINGS).timeMarksDone).toBe(0);
    expect(clockAfterTurnSent(clock, at(100), "spoken", TIMINGS).timeMarksDone).toBe(0);
    // Never goes back down.
    expect(clockAfterTurnSent({ ...clock, timeMarksDone: 3 }, at(100), "spoken", TIMINGS).timeMarksDone).toBe(3);
  });
});

describe("what is due on the student's turn", () => {
  it("timeMarksReached counts the marks the call time has reached", () => {
    expect(timeMarksReached(0, TIMINGS)).toBe(0);
    expect(timeMarksReached(TIMINGS.wrapUpStart - 1, TIMINGS)).toBe(0);
    expect(timeMarksReached(TIMINGS.wrapUpStart, TIMINGS)).toBe(1);
    expect(timeMarksReached(TIMINGS.finalStretch, TIMINGS)).toBe(2);
    expect(timeMarksReached(TIMINGS.callLength, TIMINGS)).toBe(3);
    expect(timeMarksReached(TIMINGS.backstop, TIMINGS)).toBe(3);
  });

  it("isStudentsTurn: started, not ended, not busy, and the reply has finished", () => {
    const clock = openedClock(2);
    expect(isStudentsTurn(clock, false)).toBe(true);
    expect(isStudentsTurn(clock, true)).toBe(false);
    expect(isStudentsTurn({ ...clock, silenceSince: null }, false)).toBe(false);
    expect(isStudentsTurn(endCallClock(clock, at(5)), false)).toBe(false);
  });

  it("dueTimeMark: the latest mark reached that isn't done, only on the student's turn", () => {
    const clock = openedClock(2);
    expect(dueTimeMark(clock, at(TIMINGS.wrapUpStart - 1), TIMINGS, false)).toBeNull();
    expect(dueTimeMark(clock, at(TIMINGS.wrapUpStart), TIMINGS, false)).toBe("wrapUpStart");
    // A jump over several marks sends only the last.
    expect(dueTimeMark(clock, at(TIMINGS.callLength + 5), TIMINGS, false)).toBe("callLength");
    // Busy, the persona's turn, or the call ended: nothing.
    expect(dueTimeMark(clock, at(TIMINGS.wrapUpStart), TIMINGS, true)).toBeNull();
    expect(dueTimeMark({ ...clock, silenceSince: null }, at(TIMINGS.wrapUpStart), TIMINGS, false)).toBeNull();
    expect(dueTimeMark(endCallClock(clock, at(10)), at(TIMINGS.wrapUpStart), TIMINGS, false)).toBeNull();
    // Once sent, the next mark only.
    const sent = clockAfterReplyFinished(clockAfterTurnSent(clock, at(TIMINGS.wrapUpStart), "timeMark", TIMINGS), at(TIMINGS.wrapUpStart + 4));
    expect(dueTimeMark(sent, at(TIMINGS.wrapUpStart + 5), TIMINGS, false)).toBeNull();
    expect(dueTimeMark(sent, at(TIMINGS.finalStretch), TIMINGS, false)).toBe("finalStretch");
  });

  it("dueSilenceTurn: the check-in at the silence timing, then afterCheckIn, then nothing until the student speaks", () => {
    let clock = openedClock(3);
    expect(dueSilenceTurn(clock, at(3 + TIMINGS.silence - 1), TIMINGS, false)).toBeNull();
    expect(dueSilenceTurn(clock, at(3 + TIMINGS.silence), TIMINGS, false)).toBe("checkIn");
    expect(dueSilenceTurn(clock, at(3 + TIMINGS.silence), TIMINGS, true)).toBeNull();
    // The check-in goes; Silence counts again from its reply.
    clock = clockAfterReplyFinished(clockAfterTurnSent(clock, at(23), "silence", TIMINGS), at(26));
    expect(dueSilenceTurn(clock, at(26 + TIMINGS.silenceAfterCheckIn - 1), TIMINGS, false)).toBeNull();
    expect(dueSilenceTurn(clock, at(26 + TIMINGS.silenceAfterCheckIn), TIMINGS, false)).toBe("afterCheckIn");
    // After both: nothing, however long the silence.
    clock = clockAfterReplyFinished(clockAfterTurnSent(clock, at(36), "silence", TIMINGS), at(39));
    expect(dueSilenceTurn(clock, at(500), TIMINGS, false)).toBeNull();
    // The student speaks: the check-in is armed again.
    clock = clockAfterReplyFinished(clockAfterTurnSent(clock, at(600), "spoken", TIMINGS), at(604));
    expect(dueSilenceTurn(clock, at(604 + TIMINGS.silence), TIMINGS, false)).toBe("checkIn");
  });
});

describe("a speech start with no words only pauses Silence; only the student's words reset it", () => {
  it("paused: Silence stays at its value and nothing comes due; resumed, it carries on from there (the paused time doesn't count)", () => {
    const paused = clockAfterSilencePaused(openedClock(2), at(10));
    expect(paused.silencePausedAt).toBe(at(10));
    expect(silenceSecondsAt(paused, at(200))).toBe(8);
    expect(isStudentsTurn(paused, false)).toBe(true);
    expect(dueSilenceTurn(paused, at(200), TIMINGS, false)).toBeNull();
    expect(dueTimeMark(paused, at(TIMINGS.wrapUpStart), TIMINGS, false)).toBeNull();
    // They stop at 40 s with no words: Silence carries on from 8 s, so the check-in is 12 s later.
    const resumed = clockAfterSilenceResumed(paused, at(40));
    expect(resumed.silencePausedAt).toBeNull();
    expect(silenceSecondsAt(resumed, at(40))).toBe(8);
    expect(silenceSecondsAt(resumed, at(47))).toBe(15);
    expect(dueSilenceTurn(resumed, at(40 + TIMINGS.silence - 8 - 1), TIMINGS, false)).toBeNull();
    expect(dueSilenceTurn(resumed, at(40 + TIMINGS.silence - 8), TIMINGS, false)).toBe("checkIn");
  });

  it("noise blips at 5 s and 12 s: the check-in at 20 s of real silence plus the paused time, not 20 s after the last blip", () => {
    let clock = openedClock(0);
    // A cough at 5 s (1 s), a click at 12 s (1.5 s): 2.5 s paused in all.
    clock = clockAfterSilenceResumed(clockAfterSilencePaused(clock, at(5)), at(6));
    clock = clockAfterSilenceResumed(clockAfterSilencePaused(clock, at(12)), T0 + 13_500);
    expect(silenceSecondsAt(clock, T0 + 13_500)).toBe(11);
    expect(dueSilenceTurn(clock, T0 + 22_400, TIMINGS, false)).toBeNull();
    expect(dueSilenceTurn(clock, T0 + 22_500, TIMINGS, false)).toBe("checkIn");
  });

  it("pauses don't stack: a second start while paused keeps the original paused value", () => {
    const paused = clockAfterSilencePaused(openedClock(0), at(5));
    expect(clockAfterSilencePaused(paused, at(9))).toBe(paused);
    const resumed = clockAfterSilenceResumed(clockAfterSilencePaused(paused, at(9)), at(12));
    expect(silenceSecondsAt(resumed, at(12))).toBe(5);
  });

  it("no pause off the student's turn, before the start, after the end, or while muted; nothing to resume when not paused", () => {
    const sent = clockAfterTurnSent(openedClock(2), at(10), "spoken", TIMINGS);
    expect(clockAfterSilencePaused(sent, at(11))).toBe(sent);
    const empty = emptyCallClock();
    expect(clockAfterSilencePaused(empty, at(1))).toBe(empty);
    const ended = endCallClock(openedClock(2), at(5));
    expect(clockAfterSilencePaused(ended, at(6))).toBe(ended);
    const muted = clockAfterMicMuted(openedClock(2), at(5));
    expect(clockAfterSilencePaused(muted, at(6))).toBe(muted);
    const opened = openedClock(2);
    expect(clockAfterSilenceResumed(opened, at(9))).toBe(opened);
  });

  it("muting ends an open pause at once: the mute reminder counts from the mute, never held by the pause", () => {
    const paused = clockAfterSilencePaused(openedClock(0), at(3));
    const muted = clockAfterMicMuted(paused, at(8));
    expect(muted).toMatchObject({ silencePausedAt: null, mutedSince: at(8) });
    // Silence carries on from 3 s (the 5 s paused don't count); muted time counts as silence.
    expect(silenceSecondsAt(muted, at(8))).toBe(3);
    expect(silenceSecondsAt(muted, at(18))).toBe(13);
    expect(dueMutedReminder(muted, T0 + 17_900, TIMINGS, false)).toBe(false);
    expect(dueMutedReminder(muted, at(8 + TIMINGS.mutedReminder), TIMINGS, false)).toBe(true);
  });

  it("the quiet gap: a check-in comes due only 5 s after the last speech start or end; Silence itself is unchanged", () => {
    expect(TIMINGS.quietGapAfterSpeech).toBe(5);
    // Starts speaking at 19 s, stops at 21 s with no words: Silence carries on from 19 s (20 s at 22 s).
    let clock = clockAfterSpeechEvent(openedClock(0), at(19));
    clock = clockAfterSilencePaused(clock, at(19));
    clock = clockAfterSpeechEvent(clockAfterSilenceResumed(clock, at(21)), at(21));
    expect(clock.lastSpeechEventAt).toBe(at(21));
    expect(silenceSecondsAt(clock, at(22))).toBe(20);
    expect(dueSilenceTurn(clock, T0 + 25_900, TIMINGS, false)).toBeNull();
    expect(dueSilenceTurn(clock, at(26), TIMINGS, false)).toBe("checkIn");
    expect(silenceSecondsAt(clock, at(26))).toBe(24);
    // afterCheckIn waits for it too.
    const afterCheckIn = clockAfterSpeechEvent(clockAfterReplyFinished(clockAfterTurnSent(clock, at(26), "silence", TIMINGS), at(28)), at(36));
    expect(dueSilenceTurn(afterCheckIn, at(40), TIMINGS, false)).toBeNull();
    expect(dueSilenceTurn(afterCheckIn, at(41), TIMINGS, false)).toBe("afterCheckIn");
    // Time marks don't wait.
    const late = clockAfterSpeechEvent(openedClock(0), at(TIMINGS.wrapUpStart - 1));
    expect(dueTimeMark(late, at(TIMINGS.wrapUpStart), TIMINGS, false)).toBe("wrapUpStart");
  });

  it("the quiet gap holds the mute reminder too; with no speech activity it comes 10 s after the mute", () => {
    const muted = clockAfterMicMuted(openedClock(0), at(5));
    expect(dueMutedReminder(muted, at(15), TIMINGS, false)).toBe(true);
    // A speech event at 12 s (as Anam reported it before the mute took effect): the reminder waits until 17 s.
    const heard = clockAfterSpeechEvent(muted, at(12));
    expect(dueMutedReminder(heard, T0 + 16_900, TIMINGS, false)).toBe(false);
    expect(dueMutedReminder(heard, at(17), TIMINGS, false)).toBe(true);
  });

  it("clockAfterSpeechEvent: no change before the call starts or after it ends", () => {
    const empty = emptyCallClock();
    expect(clockAfterSpeechEvent(empty, at(1))).toBe(empty);
    const ended = endCallClock(openedClock(0), at(5));
    expect(clockAfterSpeechEvent(ended, at(6))).toBe(ended);
  });

  it("the student's words (a turn) end a pause and reset Silence once the turn's reply finishes", () => {
    const paused = clockAfterSilencePaused(openedClock(0), at(15));
    const sent = clockAfterTurnSent(paused, at(17), "spoken", TIMINGS);
    expect(sent).toMatchObject({ silencePausedAt: null, silenceSince: null });
    const replied = clockAfterReplyFinished(sent, at(20));
    expect(silenceSecondsAt(replied, at(25))).toBe(5);
    // The reply finishing also counts Silence from 0, unpaused.
    expect(clockAfterReplyFinished(paused, at(30))).toMatchObject({ silencePausedAt: null, silenceSince: at(30) });
  });
});

describe("a failed silent turn", () => {
  it("clockAfterSilentTurnFailed: the failed silent turn doesn't count (never below 0)", () => {
    const checkIn = clockAfterTurnSent(openedClock(), at(20), "silence", TIMINGS);
    expect(clockAfterSilentTurnFailed(checkIn).silenceTurnsSent).toBe(0);
    expect(clockAfterSilentTurnFailed({ ...checkIn, silenceTurnsSent: 2 }).silenceTurnsSent).toBe(1);
    expect(clockAfterSilentTurnFailed({ ...checkIn, silenceTurnsSent: 0 }).silenceTurnsSent).toBe(0);
    // Its reply's end still restarts Silence, and the check-in comes due again.
    const released = clockAfterReplyFinished(clockAfterSilentTurnFailed(checkIn), at(21));
    expect(dueSilenceTurn(released, at(21 + TIMINGS.silence), TIMINGS, false)).toBe("checkIn");
  });

});

describe("the mute reminder: muted time counts as silence, the reminder comes first", () => {
  it("clockAfterMicMuted starts a muted stretch once; Silence keeps counting", () => {
    const opened = openedClock(2);
    const muted = clockAfterMicMuted(opened, at(5));
    expect(muted).toEqual({ ...opened, mutedSince: at(5), isMutedReminderSent: false });
    expect(clockAfterMicMuted(muted, at(9))).toBe(muted);
    expect(silenceSecondsAt(muted, at(25))).toBe(23);
  });

  it("mutedSecondsAt: from the later of the mute and the reply's end, only on the student's turn", () => {
    // Muted on the student's turn: from the mute.
    expect(mutedSecondsAt(clockAfterMicMuted(openedClock(2), at(5)), at(12))).toBe(7);
    // Muted during the persona's reply: from the reply's end.
    const duringReply = clockAfterMicMuted(clockAfterTurnSent(openedClock(0), at(10), "spoken", TIMINGS), at(11));
    expect(mutedSecondsAt(duringReply, at(14))).toBe(0);
    expect(mutedSecondsAt(clockAfterReplyFinished(duringReply, at(15)), at(22))).toBe(7);
    // Not muted, or the call ended: 0.
    expect(mutedSecondsAt(openedClock(2), at(60))).toBe(0);
    expect(mutedSecondsAt(endCallClock(clockAfterMicMuted(openedClock(2), at(5)), at(8)), at(60))).toBe(0);
  });

  it("dueMutedReminder: after mutedReminder seconds muted on the student's turn, once per muted stretch", () => {
    let clock = clockAfterMicMuted(openedClock(0), at(0));
    expect(dueMutedReminder(clock, at(TIMINGS.mutedReminder - 1), TIMINGS, false)).toBe(false);
    expect(dueMutedReminder(clock, at(TIMINGS.mutedReminder), TIMINGS, false)).toBe(true);
    expect(dueMutedReminder(clock, at(TIMINGS.mutedReminder), TIMINGS, true)).toBe(false);
    // Sent: done for this stretch, and the silent turns are left as they were.
    clock = clockAfterTurnSent(clock, at(10), "muted", TIMINGS);
    expect(clock).toMatchObject({ isMutedReminderSent: true, silenceTurnsSent: 0, timeMarksDone: 0, silenceSince: null });
    clock = clockAfterReplyFinished(clock, at(13));
    expect(dueMutedReminder(clock, at(500), TIMINGS, false)).toBe(false);
    // Silence counts from its reply as usual: the check-in at 20 s, then afterCheckIn 10 s after that reply.
    expect(dueSilenceTurn(clock, at(13 + TIMINGS.silence - 1), TIMINGS, false)).toBeNull();
    expect(dueSilenceTurn(clock, at(13 + TIMINGS.silence), TIMINGS, false)).toBe("checkIn");
    clock = clockAfterReplyFinished(clockAfterTurnSent(clock, at(33), "silence", TIMINGS), at(36));
    expect(dueSilenceTurn(clock, at(36 + TIMINGS.silenceAfterCheckIn), TIMINGS, false)).toBe("afterCheckIn");
    // A new muted stretch after an unmute gets its own reminder.
    const again = clockAfterMicMuted(clockAfterMicUnmuted(clock), at(40));
    expect(dueMutedReminder(again, at(40 + TIMINGS.mutedReminder), TIMINGS, false)).toBe(true);
  });

  it("dueMutedReminder: nothing when not muted, not the student's turn, or the call ended", () => {
    expect(dueMutedReminder(openedClock(0), at(500), TIMINGS, false)).toBe(false);
    const sent = clockAfterTurnSent(clockAfterMicMuted(openedClock(0), at(0)), at(5), "spoken", TIMINGS);
    expect(dueMutedReminder(sent, at(500), TIMINGS, false)).toBe(false);
    expect(dueMutedReminder(endCallClock(clockAfterMicMuted(openedClock(0), at(0)), at(5)), at(500), TIMINGS, false)).toBe(false);
  });

  it("clockAfterMicUnmuted ends the stretch and resets nothing else", () => {
    const sent = clockAfterReplyFinished(clockAfterTurnSent(clockAfterMicMuted(openedClock(0), at(0)), at(10), "muted", TIMINGS), at(13));
    const unmuted = clockAfterMicUnmuted(sent);
    expect(unmuted).toEqual({ ...sent, mutedSince: null, isMutedReminderSent: false });
    expect(silenceSecondsAt(unmuted, at(20))).toBe(7);
    const notMuted = openedClock(2);
    expect(clockAfterMicUnmuted(notMuted)).toBe(notMuted);
  });

  it("clockAfterMutedTurnFailed: the failed reminder doesn't count, so it can come due again", () => {
    const sent = clockAfterTurnSent(clockAfterMicMuted(openedClock(0), at(0)), at(10), "muted", TIMINGS);
    const failed = clockAfterReplyFinished(clockAfterMutedTurnFailed(sent), at(11));
    expect(failed.isMutedReminderSent).toBe(false);
    expect(dueMutedReminder(failed, at(11 + TIMINGS.mutedReminder), TIMINGS, false)).toBe(true);
  });
});

describe("localTime and the readout", () => {
  it("localTimeAt: the weekday and part of day in the browser's own time zone", () => {
    // 19 November 2026 is a Thursday (the Date constructor here is local time).
    expect(localTimeAt(new Date(2026, 10, 19, 9, 0))).toEqual({ weekday: "Thursday", partOfDay: "morning" });
    expect(localTimeAt(new Date(2026, 10, 19, 11, 59))).toEqual({ weekday: "Thursday", partOfDay: "morning" });
    expect(localTimeAt(new Date(2026, 10, 19, 12, 0))).toEqual({ weekday: "Thursday", partOfDay: "afternoon" });
    expect(localTimeAt(new Date(2026, 10, 19, 16, 59))).toEqual({ weekday: "Thursday", partOfDay: "afternoon" });
    expect(localTimeAt(new Date(2026, 10, 19, 17, 0))).toEqual({ weekday: "Thursday", partOfDay: "evening" });
    expect(localTimeAt(new Date(2026, 10, 22, 0, 0)).weekday).toBe("Sunday");
    expect(WEEKDAY_NAMES).toHaveLength(7);
  });

  it("formatClock: mm:ss, minutes past 59, never negative", () => {
    expect(formatClock(0)).toBe("00:00");
    expect(formatClock(5)).toBe("00:05");
    expect(formatClock(59.9)).toBe("00:59");
    expect(formatClock(65)).toBe("01:05");
    expect(formatClock(900)).toBe("15:00");
    expect(formatClock(3600)).toBe("60:00");
    expect(formatClock(-3)).toBe("00:00");
  });
});
