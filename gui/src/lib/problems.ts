// What goes wrong in the window's own code is kept, so it can be found later (src/util/problems.ts, docs/problems.md):
// the desktop app keeps it itself, whatever machine the window shows and with no server needed; in a browser, the
// server the page came from does. Only ever when something fails.

import { NOT_A_PROBLEM } from "../../../src/util/scrub";
import { electron } from "./platform";
import { renderDetails } from "./render-error";

/** What it says, then where it was thrown, on the lines after. */
export interface WindowProblem {
    message: string;
}

let toServer: ((p: WindowProblem) => void) | undefined;
/** Told before there's a connection to tell it over: a few wait for it. */
const waiting: WindowProblem[] = [];

/** In a browser: how the server is told. */
export function problemsToServer(send: (p: WindowProblem) => void) {
    toServer = send;
    for (const p of waiting.splice(0)) send(p);
}

/** Told a minute at most: something failing on every frame isn't told every frame. */
const PER_MINUTE = 60;
let minute = 0;
let told = 0;

/** Keeps a failure of the window's own. `what`: what was being done, in a word or two. */
export function reportProblem(error: unknown, what: string): void {
    try {
        const now = Date.now();
        if (now - minute >= 60_000) {
            minute = now;
            told = 0;
        }
        if (++told > PER_MINUTE) return;
        const p = { message: `${what}: ${renderDetails(error)}`.slice(0, 16_000) };
        if (electron?.problem) return electron.problem(p);
        // Never the Error itself: browsers expand its unredacted stack.
        console.error(p.message);
        if (toServer) toServer(p);
        else if (waiting.length < 10) waiting.push(p);
    } catch {
        // not kept
    }
}

/** What nothing caught: an exception in an event handler or a timer, a promise nobody waited for. */
export function watchProblems() {
    window.addEventListener("error", (e) => {
        if (e.error || !NOT_A_PROBLEM.test(e.message)) reportProblem(e.error ?? e.message, "Uncaught");
    });
    window.addEventListener("unhandledrejection", (e) => reportProblem(e.reason, "Unhandled rejection"));
    // From here on the app needn't keep what the console says of these: it's told, with where they were thrown.
    electron?.problemsWatched?.();
}
