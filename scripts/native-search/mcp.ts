// The scratch session gets one summary and its full card. Never run or approve anything.
export function mcpReply(json: string) {
    if (!json.includes('"session.mcp')) return;
    const { id, method, params } = JSON.parse(json);
    if (method !== "session.mcp") {
        if (["session.mcpResources", "session.mcpPrompts"].includes(method)) return;
        throw new Error("Unexpected MCP action");
    }
    if (params.name && params.name !== "books") throw new Error("Unexpected MCP server");
    const server = {
        name: "books", label: "Sample books", source: "project", transport: "stdio", tools: 0, status: "needs-approval",
        approval: { state: "needs-approval", reason: "changed" },
        ...(params.name ? { command: "read-sample-books", fingerprint: "shown", args: ["--sample"] } : { partial: true }),
    };
    return JSON.stringify({ id, result: { servers: [server], trusted: true, userTrusted: true, omitted: 0, savedIn: "local", meaning: "Approve this project server only." } });
}

export async function checkMcp(reply: typeof mcpReply) {
    const send = WebSocket.prototype.send;
    const reads: string[] = [];
    WebSocket.prototype.send = function (message) {
        const data = typeof message === "string" && reply(message);
        if (!data) return send.call(this, message);
        reads.push(JSON.parse(String(message)).params.name ?? "list");
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
    };
    const wait = async <T>(get: () => T, label: string) => {
        for (let n = 0; n < 500; n++) {
            const found = get();
            if (found) return found as NonNullable<T>;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("MCP check missing " + label);
    };
    const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.innerText.trim() === text && !b.disabled);
    const panel = document.querySelector<HTMLButtonElement>(".panel-btn");
    const hidden = !document.querySelector(".panel-bar");
    try {
        if (hidden) panel?.click();
        await wait(() => document.querySelector('.panel-choices, button[aria-label="Workspace actions"]'), "workspace");
        if (document.querySelector(".panel-choices")) button("Background tasks")!.click();
        (await wait(() => document.querySelector<HTMLButtonElement>('button[aria-label="Workspace actions"]'), "workspace actions")).click();
        (await wait(() => button("MCP servers"), "servers menu")).click();
        await wait(() => document.querySelector('.panel-choices, button[aria-label="Workspace actions"]'), "workspace");
        if (document.querySelector(".panel-choices")) button("Background tasks")!.click();
        (await wait(() => document.querySelector<HTMLButtonElement>(".mcp-row"), "server")).click();
        await wait(() => button("Approve and connect"), "approval");
        const text = document.querySelector<HTMLElement>(".mcp-detail")!.innerText;
        if (!text.includes("read-sample-books") || !text.includes("--sample") || !text.includes("What it runs changed") || !button("Reject")) throw new Error("Incomplete approval card");
        if (reads.join(",") !== "list,books") throw new Error("Unexpected MCP reads: " + reads.join(","));
        const close = [...document.querySelectorAll<HTMLButtonElement>(".mcp button")].find((b) => b.innerText.trim() === "Close");
        if (!close) throw new Error("Missing close button");
        close.click();
        await wait(() => !document.querySelector(".mcp-row"), "dismissal");
        return reads;
    } finally {
        WebSocket.prototype.send = send;
        if (hidden) panel?.click();
    }
}
