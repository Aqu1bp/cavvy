// The test changes one row in a full list. Measure up to the list emitted
// to Swift or the title visible in the Mac DOM, before the final paint.
import type { SessionSummary } from "../../src/server/protocol";

export async function updateTitles(id: string, send: (event: string) => void, watch: (changed: (has: (title: string) => boolean) => void) => () => void, cwd = "/project") {
    const times: number[] = [];
    let title = "", ack: (() => void) | undefined;
    const stop = watch((has) => { if (ack && has(title)) ack(); });
    try {
        const createdAt = Date.now();
        for (let i = 0; i <= 9; i++) {
            title = "List update " + i;
            const session: SessionSummary = { id, title, cwd, projectName: "project", createdAt, updatedAt: Date.now(), messages: 2,
                status: "idle", live: false, pinned: false, archived: false, settled: false };
            const event = JSON.stringify({ event: { type: "sessions.upsert", session } });
            const ms = await new Promise<number>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error("Missing " + title)), 5000);
                ack = () => { clearTimeout(timer); ack = undefined; resolve(performance.now() - start); };
                const start = performance.now();
                send(event);
            });
            if (i) times.push(ms);
        }
        return times;
    } finally { stop(); }
}

function windowList(ws: WebSocket, update: typeof updateTitles) {
    const send = (data: string) => ws.dispatchEvent(new MessageEvent("message", { data }));
    const existing = [...document.querySelectorAll(".sidebar [data-session-id]")].find((row) => row.textContent?.includes("Audit the homepage"));
    const id = existing?.getAttribute("data-session-id");
    if (!id) throw new Error("No sample session");
    return update(id, send, (changed) => {
        const observer = new MutationObserver(() => changed((t) => [...document.querySelectorAll(".srow-title")].some((el) => el.textContent === t)));
        observer.observe(document.querySelector(".sidebar")!, { childList: true, characterData: true, subtree: true });
        return () => observer.disconnect();
    });
}
export const inSidebar = `(ws) => (${windowList})(ws, ${updateTitles})`;

export function medianUpdate(times: number[]) {
    if (times.length !== 9 || !times.every(Number.isFinite)) throw new Error("Missing list samples");
    return +times.sort((a, b) => a - b)[4]!.toFixed(2);
}
