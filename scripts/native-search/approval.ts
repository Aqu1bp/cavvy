// A permission that names a variable, a host and a risk. Insert it only on
// the test client's socket. No tool runs and the prompt is never answered.
import type { PermissionInteraction } from "../../src/server/protocol";

export function approvalEvent(sessionId: string, i: number, show = true) {
    const prompt: PermissionInteraction = {
        kind: "permission", id: "approve-" + i, toolName: "Bash", title: "Check the report", heading: "Run a command",
        command: "echo report-" + i, hosts: ["reports.example.com"], secrets: ["REPORT_KEY"],
        dangerous: true, reason: "Review the destination", description: "Hidden shell description",
        options: [{ id: "yes", label: "Allow once" }, { id: "no", label: "Deny" }],
    };
    const ops = [{ op: "state", patch: { interactions: show ? [prompt] : [] } }];
    return JSON.stringify({ event: { type: "session.ops", sessionId, seq: 20_000 + i, ops } });
}

export async function windowApproval(ws: WebSocket, id: string, make: typeof approvalEvent) {
    const durations: number[] = [];
    const card = () => document.querySelector<HTMLElement>('.dock[data-kind="permission"]');
    for (let i = 0; i <= 10; i++) {
        const message = make(id, i);
        const ms = await new Promise<number>((resolve, reject) => {
            const timeout = setTimeout(() => { seen.disconnect(); reject(new Error("Missing permission")); }, 5000);
            const seen = new MutationObserver(() => {
                if (card()?.querySelector(".dock-code")?.textContent !== "echo report-" + i) return;
                const elapsed = performance.now() - start;
                clearTimeout(timeout);
                seen.disconnect();
                resolve(elapsed);
            });
            seen.observe(document.body, { subtree: true, childList: true, characterData: true });
            const start = performance.now();
            ws.dispatchEvent(new MessageEvent("message", { data: message }));
        });
        if (i) durations.push(ms);
    }
    const text = card()?.innerText ?? "";
    for (const line of ["Review the destination", "reports.example.com", "$REPORT_KEY", "Allow once", "Deny"]) {
        if (!text.includes(line)) throw new Error("Missing approval detail: " + line);
    }
    if (text.includes("Hidden shell description")) throw new Error("Repeated command description");
    // A second request should change the queue, not reset the preview
    // the user is reading. Re-send a fresh copy, as the server does.
    const next = JSON.parse(make(id, 0)).event.ops[0].patch.interactions[0] as PermissionInteraction;
    let seq = 21_000;
    const send = (interactions: PermissionInteraction[]) => {
        const ops = [{ op: "state", patch: { interactions } }];
        ws.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ event: { type: "session.ops", sessionId: id, seq: ++seq, ops } }) }));
    };
    const wait = async (ok: () => unknown) => {
        for (let i = 0; i < 250; i++) {
            if (ok()) return;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Approval preview didn't update: " + ok);
    };
    const lines = Array.from({ length: 70 }, (_, i) => ({ t: "add" as const, text: "line " + i, b: i + 1 }));
    const edit: PermissionInteraction = {
        kind: "permission", id: "edit", heading: "Edit a file", toolName: "Edit", category: "edit", title: "Edit",
        path: "report.txt", options: next.options, diff: { path: "report.txt", added: lines.length, removed: 0, status: "modified",
            hunks: [{ oldStart: 1, newStart: 1, oldLines: 0, newLines: lines.length, lines }] },
    };
    const command = { ...next, id: "long", command: lines.map((l) => "echo " + l.text).join("\n") };
    for (const first of [edit, command]) {
        const diff = first === edit;
        const preview = () => card()?.querySelector<HTMLElement>(diff ? ".dock-diff" : ".dock-code");
        send([first]);
        await wait(() => preview() && (diff ? preview()!.querySelector(".diff-more") : preview()!.textContent === first.command));
        const el = preview()!;
        el.querySelector<HTMLButtonElement>(".diff-more")?.click();
        await wait(() => !el.querySelector(".diff-more") && el.scrollHeight > el.clientHeight + 30);
        el.scrollTop = 25;
        const top = el.scrollTop;
        if (!top) throw new Error("Preview didn't scroll");
        for (const pending of [true, false]) {
            send(pending ? [first, next] : [first]);
            await wait(() => Boolean(card()?.querySelector(".dock-pager")) === pending);
            if (el !== preview() || Math.abs(el.scrollTop - top) >= 1 || el.querySelector(".diff-more")) throw new Error("Lost position in " + first.id);
        }
    }
    send([]);
    for (let i = 0; i < 500 && card(); i++) await new Promise((r) => setTimeout(r, 10));
    if (card()) throw new Error("Stale permission");
    return +durations.sort((a, b) => a - b)[5]!.toFixed(2);
}

export const approvalInWindow = `(ws, id) => (${windowApproval})(ws, id, ${approvalEvent})`;
