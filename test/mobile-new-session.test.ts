// How the phone asks for a new session (mobile/src/sessions/new-session.ts): in one session.create on a machine that
// takes it, else in steps as before; the mode only when picked; a worktree of its own unless the folder was picked itself.

import { describe, expect, test } from "bun:test";
import { planNew, startProblem, takesIntent } from "../mobile/src/sessions/new-session";

const n = { cwd: "/r", text: "fix the login", direct: false, ownOffered: true };

describe("a new session from the phone", () => {
    test("the machine says what it takes", () => {
        expect(takesIntent({ features: ["session.create.intent"] })).toBe(true);
        expect(takesIntent({})).toBe(false);
        expect(takesIntent(undefined)).toBe(false);
    });

    test("one call: its own worktree by the machine's rules, the effort and the first message in it; no mode unless picked", () => {
        expect(planNew({ ...n, model: "mock:mock-opus", effort: "high" }, true)).toEqual({ kind: "intent", create: { cwd: "/r", model: "mock:mock-opus", worktree: "auto", effort: "high", text: "fix the login" } });
        expect(planNew({ ...n, mode: "plan" }, true).create.mode).toBe("plan");
    });

    test("a folder picked itself gets no worktree; Send as message is literal", () => {
        const p = planNew({ ...n, direct: true, text: "/nope", literal: true }, true);
        expect(p.create.worktree).toBeUndefined();
        expect(p.create.literal).toBe(true);
    });

    test("an older machine: a /command checked first, its own worktree only where it offers one, then effort and send", () => {
        const p = planNew({ ...n, text: "/review now", effort: "low" }, false);
        expect(p).toEqual({ kind: "steps", check: "review", create: { cwd: "/r", worktree: { about: "/review now" } }, effort: "low", send: { text: "/review now" } });
        expect(planNew({ ...n, ownOffered: false }, false).create.worktree).toBeUndefined();
        expect(planNew({ ...n, direct: true }, false).create.worktree).toBeUndefined();
        expect(planNew({ ...n, text: "/x", literal: true }, false)).toMatchObject({ send: { literal: true } });
        expect((planNew({ ...n, text: "/x", literal: true }, false) as { check?: string }).check).toBeUndefined();
    });

    test("a refused model or effort, in the desktop's words", () => {
        expect(startProblem("effort_unavailable", { model: "Haiku", effort: "max", machine: "Mac" })).toBe("Haiku doesn't take max effort. Pick another.");
        expect(startProblem("model_unavailable", { model: "Haiku", machine: "Mac" })).toBe("Haiku isn't available on Mac. Pick another.");
        expect(startProblem("worktree_failed", { machine: "Mac" })).toBeUndefined();
    });
});
