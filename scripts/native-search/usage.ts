import type { UsageSummary, UsageTotals } from "../../src/server/protocol";

// The same synthetic range on both clients. Some of the cost has no split by token kind.
export function usageReply(json: string) {
    if (!json.includes('"usage.summary"')) return;
    const { id, method, params } = JSON.parse(json);
    if (method !== "usage.summary") return;
    const zero: UsageTotals = {
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, unknown: false,
        planEquivalent: 0, costByType: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unallocated: 0 }, cacheSavings: 0,
    };
    const totals = {
        ...zero, inputTokens: 100, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 100,
        cost: 12.5, costByType: { input: 2, output: 5, cacheRead: 1, cacheWrite: 2, unallocated: 2.5 },
    };
    const since = 1800000000000;
    const result: UsageSummary = {
        days: params.days, since, sessions: 100, totals, accounts: [], buckets: [], limits: [], approxDated: 0,
        rows: Array.from({ length: 100 }, (_, i) => ({
            provider: "mock", providerName: "Local", model: `Example ${i}`, plan: false, sessions: 1,
            inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 1, cost: 0.125, planEquivalent: 0, unknown: false,
        })),
        sources: [{ ...totals, source: "api", label: "API providers", sessions: 100 }],
        interval: params.days === 1 ? "hour" : "day",
        series: [{ ...totals, at: since, sessions: 100, sources: { api: totals, "claude-code": zero, codex: zero, plans: zero } }],
    };
    return JSON.stringify({ id, result });
}

export async function checkUsage(reply: typeof usageReply) {
    const send = WebSocket.prototype.send;
    let reads = 0;
    WebSocket.prototype.send = function (message) {
        const data = typeof message === "string" && reply(message);
        if (!data) return send.call(this, message);
        reads++;
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
    };
    const wait = async (selector: string) => {
        for (let i = 0; i < 900; i++) {
            const el = document.querySelector<HTMLElement>(selector);
            if (el) return el;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Missing usage element " + selector);
    };
    try {
        (await wait('.nav-row[title^="Search"]')).click();
        const field = await wait(".pal-input input") as HTMLInputElement;
        field.value = "Usage and plan limits";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        const action = [...document.querySelectorAll<HTMLButtonElement>(".pal-row")].find((r) => r.textContent?.includes("Usage and plan limits"));
        if (!action) throw new Error("No Usage action");
        action.click();
        await wait(".usage-figure");
        const times = [];
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Usage view"] button')];
        for (let i = 0; i < 12; i++) {
            const cost = i % 2 === 1;
            const at = performance.now();
            buttons[cost ? 0 : 1]!.click();
            times.push(performance.now() - at);
            const total = document.querySelector(".usage-figure")?.textContent;
            const split = document.querySelector(".usage-dashboard")?.textContent?.includes("Unallocated");
            if (total !== (cost ? "$12.50" : "700 tokens") || split !== cost) throw new Error("Wrong usage breakdown " + total);
        }
        if (reads !== 1) throw new Error("Changing metric requested another summary");
        (await wait('[aria-label="Close settings"]')).click();
        return +times.slice(2).sort((a, b) => a - b)[5]!.toFixed(2);
    } finally { WebSocket.prototype.send = send; }
}
