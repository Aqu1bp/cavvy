// The same synthetic history for the packaged apps and the local benchmark.
export const history = {
    older: 299, archived: 300,
    titles: Array.from({ length: 599 }, (_, i) => i === 0 ? "Auth" : `Audit the homepage ${i}`),
    conversations: Array.from({ length: 40 }, (_, i) => [`Found **saffron** on page ${i}.`]),
};

type Sample = Record<string, number>;
export function median(rows: Sample[]) {
    return Object.fromEntries(Object.keys(rows[0]!).map((k) => [k, +rows.map((r) => r[k]!).sort((a, b) => a - b)[Math.floor(rows.length / 2)]!.toFixed(2)]));
}

// Runs inside the packaged Mac window or a private copy of the built GUI.
export async function desktop(runs: number) {
    const shown: string[] = [];
    let calls = 0;
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
        if (typeof data === "string" && data.includes('"method"')) calls++;
        if (typeof data === "string" && data.includes('"session.shown"')) shown.push(JSON.stringify(JSON.parse(data).params));
        send.call(this, data);
    };
    const result = document.createElement("div");
    result.id = "result";
    try {
        const wait = async (ready: () => unknown) => {
            for (let i = 0; i < 500 && !ready(); i++) await new Promise((r) => setTimeout(r, 10));
            if (!ready()) throw new Error(String(ready));
        };
        const button = () => document.querySelector<HTMLButtonElement>('.nav-row[title^="Search"]');
        await wait(() => button() && document.body.innerText.includes("Audit the homepage"));
        button()!.click();
        await wait(() => document.querySelector(".pal-input input"));
        const input = document.querySelector<HTMLInputElement>(".pal-input input")!;
        const type = (value: string) => {
            input.value = value;
            input.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const rows = [];
        let firstBurstMs = 0;
        for (let i = 0; i <= runs; i++) {
            const start = performance.now();
            for (const key of ["a", "au"]) type(key);
            const previous = document.querySelector(".pal-row");
            type("aut");
            type("auth");
            const kept = Number(previous?.isConnected);
            const titleBurstMs = performance.now() - start;
            const exactFirst = Number(document.querySelector(".pal-label")?.textContent === "Auth");
            const t = performance.now();
            const messageMs = await new Promise<number>((resolve) => {
                const observer = new MutationObserver(() => {
                    if (!document.querySelector(".pal-snippet mark")) return;
                    observer.disconnect();
                    resolve(performance.now() - t);
                });
                observer.observe(document.querySelector(".pal-list")!, { subtree: true, childList: true });
                type("saffron");
            });
            if (!i) firstBurstMs = titleBurstMs;
            else rows.push({ titleBurstMs, kept, exactFirst, messageMs, hits: document.querySelectorAll(".pal-snippet mark").length });
            if (i === runs) break;
            type("");
            await new Promise((r) => requestAnimationFrame(r));
        }
        const before = shown.length, startCalls = calls;
        document.querySelector<HTMLButtonElement>(".pal-row")!.click();
        await wait(() => document.querySelector(".transcript")?.textContent?.includes("saffron"));
        await wait(() => document.body.innerText.includes("1 of 1"));
        const opened = shown.slice(before);
        result.textContent = JSON.stringify({ rows, firstBurstMs, openShown: opened.length, distinct: new Set(opened).size, calls: calls - startCalls });
        result.dataset.status = "ok";
    } catch (error) {
        result.textContent = String(error);
        result.dataset.status = "failed";
    }
    document.body.append(result);
}
