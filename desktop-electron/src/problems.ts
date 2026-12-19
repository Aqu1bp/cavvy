// What goes wrong in the app's own process and in its window, kept where `cavvy problems` reads it
// (src/util/problems.ts, docs/problems.md). The server keeps its own; here is what only the app knows: that the
// server stopped, that the window's page crashed, what the page's code threw. Started from the Finder, the app's
// stderr is nowhere, so this is the only record.
//
// Nothing of Electron's here: the browser's code uses it too, and is tested without Electron.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { errorProblem, ProblemLog, problemsFile, type Problem } from "../../src/util/problems";
import { redact, registerSecret } from "../../src/util/redact";
import { NOT_A_PROBLEM, whole } from "../../src/util/scrub";

let version = "?";
let build: string | undefined;

/**
 * In Cavvy's folder, found as the server finds it (src/config/paths.ts). Never made here: the server makes it, and
 * first moves an older install's there. Until it's there, what's recorded waits.
 */
function file(): string | undefined {
    const named = process.env.CAVVY_HOME || process.env.HARNESS_HOME;
    const home = named ? resolve(named) : join(homedir(), ".cavvy");
    return existsSync(home) ? problemsFile(join(home, "logs")) : undefined;
}

let made: ProblemLog | undefined;
/** Made when something first goes wrong. */
const log = {
    record(p: Problem) {
        try {
            (made ??= new ProblemLog({ file, source: "main", version, build: () => build })).record(p);
        } catch {
            // not kept
        }
    },
    flush: () => made?.flush(),
    drain: () => made?.drain(),
};

/**
 * The server is up (its handshake). `token`: what the window signs in to it with, taken out of anything kept from
 * here on. `id`: which build this is, which the app's own code has no other way to know. And Cavvy's folder is
 * there now: what waited for it is written.
 */
export function problemsReady(token: unknown, id: unknown) {
    if (typeof token === "string") registerSecret(token, "gui-token");
    if (typeof id === "string" && /^[0-9a-z][0-9a-z.-]{5,60}$/.test(id)) build = id;
    log.drain();
}

/** Something of the app's own went wrong: printed as before, and kept. */
export function problem(message: string, e?: unknown) {
    const p = e === undefined ? { message } : errorProblem(e, message);
    console.error(`[cavvy] ${p.message}${p.stack ? `\n${p.stack}` : ""}`);
    log.record(p);
}

/** Kept without a word: what's already been printed, or is the page's to say. */
export function record(p: Problem) {
    log.record(p);
}

/** What the window told the app went wrong in its code (gui/src/lib/problems.ts). */
export function windowProblem(p: unknown) {
    const v = p as { message?: unknown; session?: unknown } | null;
    if (!v || typeof v.message !== "string") return;
    const message = whole(redact(v.message), 16_000);
    console.error(`[gui problem] ${message.split("\n", 1)[0]}`);
    log.record({ source: "window", message, ...(typeof v.session === "string" ? { session: v.session.slice(0, 200) } : {}) });
}

/**
 * An error or a warning in the window's console. `told`: the page tells the app itself of what nothing caught
 * (windowProblem), so the console's own line for those isn't kept a second time.
 */
export function consoleProblem(level: "error" | "warning", message: string, told: boolean) {
    if (NOT_A_PROBLEM.test(message)) return;
    if (level === "error" && told && message.startsWith("Uncaught ")) return;
    log.record({ source: "window", message, ...(level === "warning" ? { level } : {}) });
}

/**
 * The app's own process, of this version: what it throws and nothing catches. It goes on as it would have: both are
 * only listened to. A promise nobody waited for is heard as the warning Node gives of it (its text is the error's
 * stack; a second one, of the same name, only says what a rejection is): listening for the rejection itself would
 * take the place of that warning, and of the exit code that goes with it.
 */
export function watchProblems(appVersion: string) {
    version = appVersion;
    process.on("uncaughtExceptionMonitor", (e) => log.record(errorProblem(e, "Uncaught exception")));
    process.on("warning", (w) => {
        if (w.name === "UnhandledPromiseRejectionWarning" && !w.message.startsWith("Unhandled promise rejection. This error originated either by throwing")) log.record({ message: `Unhandled rejection: ${w.message}` });
    });
    process.on("exit", () => log.flush());
}
