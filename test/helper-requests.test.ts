import { afterAll, expect, test } from "bun:test";
import type { ChatRequest, ProviderClient, StopReason } from "../src/providers/types";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { completeSession, oneOff } = await import("../src/agent/helper-requests");
const { Session } = await import("../src/agent/session");
const { REVIEW_REQUEST, ReviewRefused } = await import("../src/permissions/classifier");
const { getProvider } = await import("../src/providers/registry");
const { registerFreshSecret, forgetFreshSecret } = await import("../src/util/redact");
afterAll(iso.cleanup);

function fixture(stopReason: StopReason = "end_turn") {
    const requests: ChatRequest[] = [];
    const client: ProviderClient = {
        listModels: async () => { throw new Error("unexpected model listing"); },
        stream: async (req) => {
            requests.push(req);
            return {
                role: "assistant", content: [{ type: "text", text: "answer" }], model: req.model.id, provider: req.model.provider, stopReason,
                usage: { inputTokens: 3, outputTokens: 4, cost: 0.25 },
            };
        },
    };
    const model = { provider: "openai", id: "main" };
    const listings = [{ provider: getProvider(model.provider)!, status: "ok" as const, models: [{ provider: model.provider, id: "gpt-6-luna" }] }];
    const session = Session.create(tempDir(), { persist: false });
    const costs: number[] = [];
    const source = {
        session, client, model, listings, settings: { smallModel: "absent:model" },
        onUsage: (_usage: unknown, cost: { usd: number }) => { costs.push(cost.usd); },
    };
    return { source, requests, session, costs };
}

test("an unavailable helper falls back on the same provider and charges that model exactly once", async () => {
    const { source, requests, session, costs } = fixture();
    const hidden = "sample-hidden-value-for-unit-test";
    registerFreshSecret(hidden, "fixture");
    try {
        expect(await completeSession(source, "Summarize", "Keep out " + hidden)).toBe("answer");
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({ model: { provider: "openai", id: "gpt-6-luna" }, tools: [], lightweight: true, effort: "low", maxTokens: 2048 });
        expect(JSON.stringify(requests[0]!.messages)).not.toContain(hidden);
        expect(JSON.stringify(requests[0]!.messages)).toContain("Keep out");
        expect(costs).toEqual([0.25]);
        expect(session.cost).toBe(0.25);
        expect(session.usageByModel.get("openai:gpt-6-luna")?.usage.outputTokens).toBe(4);
        expect(session.messages).toEqual([]);
    } finally {
        forgetFreshSecret(hidden);
        session.release();
    }
});

test("a chosen reviewer failure cannot be routed to a helper or a preselected target", async () => {
    const { source, requests, session, costs } = fixture();
    const settings = { ...source.settings, reviewModel: "absent:review" };
    try {
        await expect(completeSession({ ...source, settings }, "Check", "Action", undefined, { review: "fast", target: source })).rejects.toThrow(/reviewer you chose/);
        expect(requests).toEqual([]);
        expect(costs).toEqual([]);
    } finally {
        session.release();
    }
});

test("both review stages use their own limits and a refusal still counts usage", async () => {
    const { source, requests, session, costs } = fixture("refusal");
    try {
        for (const review of ["fast", "full"] as const) {
            await expect(completeSession(source, "Check", "Action", undefined, { review, maxTokens: 1 })).rejects.toBeInstanceOf(ReviewRefused);
            expect(requests.at(-1)).toMatchObject({ model: source.model, ...REVIEW_REQUEST[review] });
        }
        expect(costs).toEqual([0.25, 0.25]);
    } finally {
        session.release();
    }
});

test("cancelling during target selection launches nothing and a project request has no session costs", async () => {
    const { source, requests, session, costs } = fixture();
    try {
        const controller = new AbortController();
        const pending = completeSession(source, "Summarize", "Brief", controller.signal);
        controller.abort(new Error("closed"));
        await expect(pending).rejects.toThrow("closed");
        expect(requests).toEqual([]);
        await oneOff(source, "Suggest", "name", { maxTokens: 100, effort: "low" });
        expect(requests).toHaveLength(1);
        expect(requests[0]).not.toHaveProperty("account");
        expect(costs).toEqual([]);
        expect(session.cost).toBe(0);
    } finally {
        session.release();
    }
});
