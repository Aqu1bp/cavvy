// The phone's suggested tasks: what Start starts with (the desktop's model and effort rules), and how Start reports.

import { describe, expect, test } from "bun:test";
import type { ModelSummary, ProviderModels, SuggestionState } from "../src/server/protocol";
import { blockedWhy, pickFor, startSuggestion, whyLine } from "../mobile/src/suggest/start";

const model = (ref: string, efforts?: string[]): ModelSummary => ({ ref, id: ref.split(":")[1], name: ref, ...(efforts ? { efforts } : {}) }) as unknown as ModelSummary;
const lists = (...models: ModelSummary[]): ProviderModels[] => [{ provider: "p", models } as unknown as ProviderModels];
const sug = (o: Partial<SuggestionState> = {}): SuggestionState => ({ id: "call_1", title: "Fix the flaky test", prompt: "Make it pass", why: "It failed once.", at: 1, state: "pending", ...o });
const state = { cwd: "/r", branch: "main", model: { ref: "p:a" } as never, effort: undefined };

describe("what the phone's Start starts with", () => {
    test("the agent's hint where the machine has it, else the session's model, else the default", () => {
        expect(pickFor(sug({ hint: { model: "p:b" } }), state, lists(model("p:a"), model("p:b")), { model: "p:c" }).model).toBe("p:b");
        expect(pickFor(sug({ hint: { model: "p:gone" } }), state, lists(model("p:a")), { model: "p:c" }).model).toBe("p:a");
        expect(pickFor(sug(), { ...state, model: { ref: "p:gone" } as never }, lists(model("p:c")), { model: "p:c" }).model).toBe("p:c");
    });

    test("a new worktree where the folder is a Git repository", () => {
        expect(pickFor(sug(), state, lists(model("p:a")), undefined).worktree).toBe(true);
        expect(pickFor(sug(), { ...state, branch: undefined }, lists(model("p:a")), undefined).worktree).toBe(false);
    });

    test("waits for the models, and says why", () => {
        const pick = pickFor(sug(), state, undefined, undefined);
        expect(blockedWhy(pick, { connected: true, listed: false, machine: "Mac" })).toBe("Loading models…");
        expect(blockedWhy(pick, { connected: false, listed: false, machine: "Mac" })).toBe("Mac isn't connected.");
        expect(blockedWhy(pickFor(sug(), state, lists(model("p:a")), undefined), { connected: true, listed: true, machine: "Mac" })).toBeUndefined();
    });

    test("the why line that only repeats the title isn't shown", () => {
        expect(whyLine({ title: "Fix the flaky test", why: "fix the flaky test." })).toBeUndefined();
    });
});

describe("the phone's Start", () => {
    const pick = pickFor(sug(), state, lists(model("p:a")), undefined);

    test("claims, starts, and says where it went", async () => {
        const said: Record<string, unknown>[] = [];
        const out = await startSuggestion(
            { sessionId: "s1", sessionTitle: "Work", suggestion: sug(), pick, machine: "Mac" },
            {
                suggestion: async (p) => (said.push(p), p.action === "claim" ? { claimedAt: 5 } : null),
                start: async (p) => {
                    expect(p).toMatchObject({ cwd: "/r", title: "Fix the flaky test", prompt: "Make it pass", model: "p:a", worktree: true, origin: { key: "s1#call_1", session: "s1", title: "Work" } });
                    return { sessionId: "s2", title: "Fix the flaky test", cwd: "/r-wt" };
                },
            },
        );
        expect(out.kind).toBe("started");
        expect(said.map((p) => p.action)).toEqual(["claim", "started"]);
        expect(said[1]).toMatchObject({ claimedAt: 5, started: { sessionId: "s2" } });
    });

    test("a refused start goes back to pending with the reason", async () => {
        const said: Record<string, unknown>[] = [];
        const err = Object.assign(new Error("x"), { code: "not_git" });
        const out = await startSuggestion(
            { sessionId: "s1", sessionTitle: "Work", suggestion: sug(), pick, machine: "Mac" },
            {
                suggestion: async (p) => (said.push(p), {}),
                start: async () => {
                    throw err;
                },
            },
        );
        expect(out).toEqual({ kind: "failed", message: "/r isn't a Git repository." });
        expect(said.at(-1)).toMatchObject({ action: "failed", message: "/r isn't a Git repository." });
    });

    test("a folder to trust asks first", async () => {
        const out = await startSuggestion(
            { sessionId: "s1", sessionTitle: "Work", suggestion: sug(), pick, machine: "Mac" },
            {
                suggestion: async () => ({}),
                start: async () => {
                    throw Object.assign(new Error("trust"), { code: "needs_trust", folder: "/r" });
                },
            },
        );
        expect(out).toEqual({ kind: "trust", folder: "/r" });
    });
});
