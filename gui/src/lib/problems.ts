// What goes wrong in the window's own code is kept, so it can be found later (src/util/problems.ts, docs/problems.md):
// the desktop app keeps it itself, whatever machine the window shows and with no server needed; in a browser, the
// server the page came from does. Only ever when something fails.

import { NOT_A_PROBLEM } from "../../../src/util/scrub";
import { electron } from "./platform";
import { renderDetails } from "./render-error";

/** What it says, then where it was thrown, on the lines after. `session`: the one it's about, when it's about one. */
export interface WindowProblem {
    message: string;
    session?: string;
}

let toServer: ((p: WindowProblem) => boolean) | undefined;
/** Told while there's no connection to tell it over (before the first, between two): a few wait for it. */
const waiting: WindowProblem[] = [];
const tell = (p: WindowProblem) => void (toServer?.(p) || (waiting.length < 10 && waiting.push(p)));

/** In a browser: how the server is told (false: there's no connection to send it over), said each time one opens. */
export function problemsToServer(send: (p: WindowProblem) => boolean) {
    toServer = send;
    waiting.splice(0).forEach(tell);
}

/** Told a minute at most: something failing on every frame isn't told every frame. */
const PER_MINUTE = 60;
let minute = 0;
let told = 0;

/** Keeps a failure of the window's own. `what`: what was being done, in a word or two. */
export function reportProblem(error: unknown, what: string, session?: string): void {
    try {
        const now = Date.now();
        if (now - minute >= 60_000) {
            minute = now;
            told = 0;
        }
        if (++told > PER_MINUTE) return;
        // Whole, or not at all: what it's told to knows secrets this window doesn't, and takes them out before it cuts.
        const text = renderDetails(error);
        const p = { message: `${what}: ${text.length > 200_000 ? "too long to keep" : text}`, session };
        if (electron?.problem) return electron.problem(p);
        // Never the Error itself: browsers expand its unredacted stack.
        console.error(p.message);
        tell(p);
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
