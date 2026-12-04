// How long a tap takes to show its result, measured on the phone: from the
// finger lifting (when the tap acts; the pressed look shows at the touch) to
// the first frame drawn after what it leads to has rendered. Two kinds of
// result:
//
// - in place: the frame after the tap's handler ran (a pressed look, a row
//   that opens, a sheet that starts to come up);
// - shown: a screen or sheet it opened has drawn its content, or the change it
//   asked a machine for has come back (an ask answered).
//
// Printed to the log as "[tap] what: ms". A build made to measure
// (EXPO_PUBLIC_TAP_LOG=1) also keeps them, for reading off a device.

import { writeJson } from "../state/persist";

let tapAt = 0;
let liftAt = 0;
let tapWhat = "";

export interface TapSample {
    what: string;
    ms: number;
    at: number;
}

export const samples: TapSample[] = [];

const KEEP = process.env.EXPO_PUBLIC_TAP_LOG === "1";

function record(what: string, start: number) {
    const ms = Math.round(performance.now() - start);
    samples.push({ what, ms, at: Date.now() });
    if (samples.length > 300) samples.shift();
    console.log(`[tap] ${what}: ${ms} ms`);
    if (KEEP) writeJson("tap-samples", samples);
}

export function markTap(what?: string) {
    tapAt = performance.now();
    liftAt = 0;
    tapWhat = what ?? "";
}

/** The finger lifted and the tap acts: what it leads to is timed from here. */
export function markLift() {
    if (tapAt) liftAt = performance.now();
}

const startOf = () => liftAt || tapAt;

/** A tap's handler ran: what it changed in place is drawn in the next frame. The tap stays open for a screen it opens. */
export function markHandled() {
    const start = startOf();
    if (!tapAt) return;
    const what = `${tapWhat || "tap"} (in place)`;
    // React renders a tap's own updates right after its handler, before this.
    queueMicrotask(() => requestAnimationFrame(() => record(what, start)));
}

/** What a tap led to has rendered: the next frame is when it's on screen. `more`: a first state (loading), with the rest to come. */
export function markShown(what: string, more = false) {
    if (!tapAt) return;
    const start = startOf();
    if (!more) tapAt = 0;
    // A touch that led nowhere a while ago isn't what this answers.
    if (performance.now() - start > 3000) return;
    const label = tapWhat ? `${tapWhat} → ${what}` : what;
    requestAnimationFrame(() => record(label, start));
}
