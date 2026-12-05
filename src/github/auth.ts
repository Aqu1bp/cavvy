// Signing gh in from the GitHub page (github.signIn), without a session: the sign-in a session's card runs
// (src/agent/sign-in.ts, the "gh" recipe), started at once, its device code handed to the page; a `github.auth`
// event says when it's done. One at a time per machine: asking again while one runs answers with its code.

import { SignInFlow, type SignInHost, type SignInView } from "../agent/sign-in";
import { findRecipe, SIGN_IN_RECIPES } from "../agent/sign-in-recipes";
import { ghError } from "./gh";
import type { GhSignIn } from "./types";

/** Where a device code is entered for github.com (gh 2.103 prints it after the code). */
const DEVICE_PAGE = "https://github.com/login/device";

type Done = (r: { signedIn: boolean; login?: string }) => void;

export interface GhAuthDeps {
    host: () => SignInHost;
    /** How long a code is waited on before the sign-in is given up. */
    timeoutMs?: number;
}

export class GhAuth {
    private running: { flow: SignInFlow; view: Promise<GhSignIn>; stop: AbortController; done: Done[] } | undefined;
    constructor(private readonly d: GhAuthDeps) {}

    /** Starts a sign-in (or answers with the one under way): signed in already, or the code to enter. `done`: when it ends. */
    start(done?: Done): Promise<GhSignIn> {
        if (this.running) {
            if (done) this.running.done.push(done);
            return this.running.view;
        }
        const recipe = findRecipe("gh", SIGN_IN_RECIPES);
        if (!recipe) return Promise.reject(ghError("gh", "Signing in to GitHub isn't available here."));
        const stop = new AbortController();
        let answer!: (v: GhSignIn) => void;
        let fail!: (e: Error) => void;
        const view = new Promise<GhSignIn>((resolve, reject) => {
            answer = resolve;
            fail = reject;
        });
        let started = false;
        let answered = false;
        const once = (v: GhSignIn | Error) => {
            if (answered) return;
            answered = true;
            if (v instanceof Error) fail(v);
            else answer(v);
        };
        const flow: SignInFlow = new SignInFlow({
            wants: [{ target: "gh", recipe }],
            host: this.d.host(),
            show: (v: SignInView) => {
                // The question the card would ask: the page already asked it (its Sign in button).
                if (v.step === "ask" && !started) {
                    started = true;
                    queueMicrotask(() => flow.act({ action: "start" }));
                    return;
                }
                // The code ran out: this sign-in is over, and the next Sign in starts a new one.
                if (v.expired) {
                    stop.abort();
                    return;
                }
                // gh prints the code a line before the page's address: the page is github.com's device page, so it's sent with the code.
                if (v.step === "code" && v.code) once({ signedIn: false, code: v.code, url: v.url ?? DEVICE_PAGE });
                else if (v.step === "browser" && v.url && !v.busy) once({ signedIn: false, url: v.url });
                else if ((v.ended && v.error) || v.step === "command") {
                    once(v.step === "command" ? ghError("gh_missing", "GitHub needs the GitHub CLI.") : ghError("gh", v.error!));
                    stop.abort();
                }
            },
        });
        const dones: Done[] = done ? [done] : [];
        this.running = { flow, view, stop, done: dones };
        const limit = setTimeout(() => stop.abort(), this.d.timeoutMs ?? 15 * 60_000);
        void flow
            .run(stop.signal)
            .then((o) => {
                const r = o.results[0];
                const signedIn = o.end === "done" && (r?.state === "in" || r?.state === "unverified");
                if (r?.state === "none") once(ghError("gh_missing", "GitHub needs the GitHub CLI."));
                once({ signedIn, ...(r?.who ? { login: r.who } : {}) });
                if (started) for (const f of dones) f({ signedIn, ...(r?.who ? { login: r.who } : {}) });
            })
            .catch((e) => {
                once(e instanceof Error ? e : new Error(String(e)));
                if (started) for (const f of dones) f({ signedIn: false });
            })
            .finally(() => {
                clearTimeout(limit);
                if (this.running?.flow === flow) this.running = undefined;
            });
        return view;
    }

    stop() {
        this.running?.stop.abort();
    }
}
