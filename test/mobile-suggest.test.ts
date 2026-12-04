// The phone's suggested tasks: what Start starts with (the desktop's model and effort rules), and Start on the
// suggesting session's machine through the desktop's steps (gui/src/lib/suggestions.ts).

import { describe, expect, test } from "bun:test";
import type { ModelSummary, ProviderModels, SuggestionState } from "../src/server/protocol";
import { blockedWhy, pickFor, startOn, whyLine } from "../mobile/src/suggest/start";
// The class the phone's machine.ts rejects with (it re-exports it).
import { RpcError } from "../gui/src/lib/rpc";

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
    const o = { sessionId: "s1", sessionTitle: "Work", suggestion: sug(), pick, models: [model("p:a")] };
    const machine = (start: (p: any) => Promise<unknown>, said: Record<string, unknown>[] = []) =>
        ({ name: "Mac", call: async (method: string, p: any) => (method === "tasks.start" ? start(p) : (said.push(p), p.action === "claim" ? { claimedAt: 5 } : null)) }) as never;

    test("claims, starts on the session's machine, and says where it went", async () => {
        const said: Record<string, unknown>[] = [];
        const out = await startOn(
            machine(async (p) => {
                expect(p).toMatchObject({ cwd: "/r", title: "Fix the flaky test", prompt: "Make it pass", model: "p:a", worktree: true, origin: { key: "s1#call_1", session: "s1", title: "Work" } });
                expect(p.origin.machine).toBeUndefined();
                return { sessionId: "s2", title: "Fix the flaky test", cwd: "/r-wt" };
            }, said),
            o,
            () => undefined,
            () => undefined,
        );
        expect(out.kind).toBe("started");
        expect(said.map((p) => p.action)).toEqual(["claim", "started"]);
        expect(said[1]).toMatchObject({ claimedAt: 5, started: { sessionId: "s2" } });
        expect((said[1] as any).started.machine).toBeUndefined();
    });

    test("a refusal from the machine (the phone's RpcError) goes back to pending with the desktop's reason", async () => {
        const said: Record<string, unknown>[] = [];
        const out = await startOn(
            machine(async () => {
                throw new RpcError("x", "no_folder", "/gone");
            }, said),
            o,
            () => undefined,
            () => undefined,
        );
        expect(out).toEqual({ kind: "failed", message: "No folder /gone on Mac." });
        expect(said.at(-1)).toMatchObject({ action: "failed", message: "No folder /gone on Mac." });
    });

    test("no answer is offered again", async () => {
        const out = await startOn(
            machine(async () => {
                throw new RpcError("Lost the connection to Mac.", "disconnected");
            }),
            o,
            () => undefined,
            () => undefined,
        );
        expect(out).toEqual({ kind: "failed", message: "Mac didn't answer.", retry: true });
    });

    test("a folder to trust asks first, then starts again", async () => {
        const asked: string[] = [];
        let again = 0;
        const out = await startOn(
            machine(async () => {
                throw new RpcError("trust", "needs_trust", "/r");
            }),
            o,
            (folder, then) => (asked.push(folder), then()),
            () => again++,
        );
        expect(out).toEqual({ kind: "trust" });
        expect(asked).toEqual(["/r"]);
        expect(again).toBe(1);
    });
});
