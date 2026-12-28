/**
 * CallWaitingRoom.tsx
 * The waiting screen for a live call: shown in the lobby's place from the Join click until
 * the student has a place in the call line. It says the student is in line and their
 * number ("You're next"), or that they already have a call open in another tab or on
 * another device, with one button to go back to the lobby. The words are
 * callWaitingRoomCopy's (lib/call-place.ts); the view comes from hooks/useCallPlace.ts,
 * which keeps asking by itself, so this screen has nothing to refresh.
 * Generic: it names no stage, persona or vendor, so any call can use it.
 */

"use client";

import { callWaitingRoomCopy, type CallPlaceView } from "@/lib/call-place";

type CallWaitingRoomProps = {
  /** Where the page stands with the line. */
  view: CallPlaceView;
  /** The button: leave the line (or leave the "another tab" screen) and go back to the lobby. */
  onLeave: () => void;
};

/**
 * Renders the waiting screen for the view.
 * @param props - The view and what the button does
 * @returns The screen, centred where the lobby was
 */
export function CallWaitingRoom({ view, onLeave }: CallWaitingRoomProps): React.ReactElement {
  const copy = callWaitingRoomCopy(view);

  return (
    <section className="flex-1 bg-surface p-4 lg:p-xl flex flex-col items-center relative overflow-y-auto min-w-0">
      <div className="max-w-xl w-full flex flex-col items-center gap-6 my-auto text-center">
        {copy.heading ? <h2 className="font-display text-display text-primary">{copy.heading}</h2> : null}
        {/* Read out when the number in line changes. */}
        <p className="font-body-lg text-body-lg text-on-surface" role="status" aria-live="polite">
          {copy.line}
        </p>
        {copy.note ? <p className="font-body-md text-body-md text-on-surface-variant">{copy.note}</p> : null}
        {copy.button ? (
          <button
            type="button"
            onClick={onLeave}
            className="h-12 px-6 rounded-xl border border-outline-variant bg-surface text-primary font-label-md text-label-md hover:bg-surface-container-low transition-colors"
          >
            {copy.button}
          </button>
        ) : null}
      </div>
    </section>
  );
}
