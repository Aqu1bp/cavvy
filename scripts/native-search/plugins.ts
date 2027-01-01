import type { PluginsInfo } from "../../src/server/protocol";

// Only synthetic listings. Neither app should fetch a logo or change the catalog.
export function pluginsReply(json: string) {
    if (!json.includes('"plugins.')) return;
    const { method, id } = JSON.parse(json);
    if (!method?.startsWith("plugins.")) return;
    if (method !== "plugins.list") throw new Error("Unexpected action in plugin check");
    const count = 200;
    const result: PluginsInfo = {
        trusted: false,
        marketplaces: [{ name: "sample", source: "sample", kind: "directory", plugins: count, warnings: [], lastUpdated: new Date(Date.now() - 400 * 86_400_000).toISOString() }],
        plugins: Array.from({ length: count }, (_, i) => ({
            name: `Item ${i}`, id: `item-${i}@sample`, marketplace: "sample", scopes: {}, enabled: false, errors: [],
            description: i === 199 ? "Needle" : "Example",
            category: ["Developer tools", "Productivity", "Test", "DevOps", "Data"][i % 5],
        })),
    };
    return JSON.stringify({ id, result });
}

export async function checkPlugins(reply: typeof pluginsReply, proposed: boolean) {
    const send = WebSocket.prototype.send;
    let reads = 0;
    WebSocket.prototype.send = function (message) {
        const data = typeof message === "string" && reply(message);
        if (!data) return send.call(this, message);
        reads++;
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
    };
    const wait = async (selector: string, label?: string) => {
        for (let i = 0; i < 600; i++) {
            const el = Array.from(document.querySelectorAll<HTMLElement>(selector)).find((e) => !label || e.textContent?.trim() === label);
            if (el) return el;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Missing plugin control " + (label ?? selector));
    };
    try {
        (await wait('button[aria-label="Settings"]')).click();
        (await wait(".settings-pills button", "Plugins")).click();
        await wait(".plugin-card-main");
        const field = await wait('input[aria-label="Search plugins"]') as HTMLInputElement;
        const find = (q: string) => {
            field.value = q;
            field.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const chips = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Category"] .chip'));
        const labels = () => chips().map((c) => c.textContent?.replace(/\s+/g, "")).join(" ");
        if (labels() !== "All200 Data40 Deployment40 Development40 Productivity40 Testing40") throw new Error("Wrong plugin categories: " + labels());
        find("testing");
        if (labels() !== "All40 Testing40") throw new Error("Wrong category counts");
        chips()[1]!.click();
        find("needle");
        if (labels() !== "All1 Data1 Testing0" || document.querySelector(".plugin-card-main")) throw new Error("Lost the selected category");
        chips()[0]!.click();
        find("testing");
        if (document.querySelectorAll(".plugin-card-main").length !== 40) throw new Error("Missing category alias");
        const times = [];
        for (let i = 0; i < 12; i++) {
            const at = performance.now();
            find(i % 2 ? "needle" : "NEED");
            times.push(performance.now() - at);
            const rows = document.querySelectorAll(".plugin-card-main");
            if (rows.length !== 1 || !rows[0]?.textContent?.includes("Item 199")) throw new Error("Wrong plugin match");
        }
        (await wait(".plugin-card-main")).click();
        await wait('[data-scope="user"][aria-checked="true"]');
        if (document.querySelectorAll(".option-list [data-scope]").length !== 1) throw new Error("The catalog has no project");
        (await wait(".dlg-close")).click();
        (await wait('.segmented[aria-label="Show"] button', "Marketplaces 1")).click();
        const update = (await wait(".plugin-row .row-sub")).textContent?.split("updated ")[1];
        if (!update || (proposed && update.endsWith(" ago"))) throw new Error("Expected a calendar date for an old catalog");
        if (reads !== 1) throw new Error("More than one plugin request");
        (await wait('[aria-label="Close settings"]')).click();
        return +times.slice(2).sort((a, b) => a - b)[5]!.toFixed(3);
    } finally { WebSocket.prototype.send = send; }
}
