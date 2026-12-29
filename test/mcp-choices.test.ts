import { expect, test } from "bun:test";
import type { McpServerInfo } from "../src/mcp/info";
import { mcpChoices, offerCounts, offers, transportName } from "../src/mcp/presentation";
import { shownName, statusLabel } from "../gui/src/lib/mcp";

const project: McpServerInfo = {
    name: "books", label: "books", source: "project", transport: "stdio", tools: 0,
    status: "needs-approval", approval: { state: "needs-approval" }, fingerprint: "shown",
};

test("a project requires a full, enabled description to offer approval", () => {
    expect(mcpChoices(project)).toMatchObject({ review: true, approve: true, reject: true, revoke: false });
    for (const extra of [{ disabledInFile: true }, { fingerprint: undefined }, { partial: true }]) {
        expect(mcpChoices({ ...project, ...extra })).toMatchObject({ review: true, approve: false });
    }
    expect(mcpChoices({ ...project, approval: { state: "rejected" } })).toMatchObject({ review: true, approve: true, reject: false });
    expect(mcpChoices({ ...project, source: "settings" })).toMatchObject({ review: false, approve: false, reject: false });
});

test("a folder-wide approval can be rejected individually but cannot be revoked individually", () => {
    const enabled = { ...project, status: "connected", approval: { state: "approved" } } as const;
    expect(mcpChoices(enabled)).toMatchObject({ approve: false, reject: true, revoke: true, reconnect: true });
    expect(mcpChoices({ ...enabled, approval: { ...enabled.approval, viaAll: true } })).toMatchObject({ approve: false, reject: true, revoke: false });
});

test("sign-in, stored credentials and reconnect follow the server's actual state", () => {
    const server = { ...project, source: "settings", approval: undefined, transport: "sse", signedIn: true } as const;
    expect(mcpChoices({ ...server, status: "needs-auth" })).toMatchObject({ signin: true, signout: true, reconnect: false });
    expect(mcpChoices({ ...server, status: "failed" })).toMatchObject({ signin: false, signout: true, reconnect: true });
    expect(mcpChoices({ ...server, transport: "stdio", status: "disabled" })).toMatchObject({ signin: false, signout: false, reconnect: false });
});

test("wire counts omit empty fields, count templates once and match the visible list", () => {
    expect(offerCounts({ tools: [], templates: [], prompts: [] })).toEqual({ tools: 0 });
    const counts = offerCounts({ tools: [{}], resources: [{}], templates: [{}], prompts: [{}] });
    expect(counts).toEqual({ tools: 1, resources: 2, prompts: 1 });
    expect(offers(counts)).toBe("1 tool · 2 resources · 1 prompt");
    expect(offers(counts, true)).toBe("1 tool · 2 resources (attach with @) · 1 prompt (run as /mcp__…)");
    expect(statusLabel({ status: "connected", ...counts }).text).toBe("Connected · 1 tool · 2 resources · 1 prompt");
    expect((["stdio", "sse", "http", "ws"] as const).map(transportName)).toEqual(["stdio", "SSE", "Streamable HTTP", "WebSocket"]);
    expect(shownName("ab\u202ecd\n")).toBe("ab⟨U+202E⟩cd⟨U+000A⟩");
    expect(shownName("a".repeat(125))).toBe("a".repeat(100) + "…");
});
