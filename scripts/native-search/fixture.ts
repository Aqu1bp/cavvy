// The same synthetic history for the packaged apps and the local benchmark.
export const history = {
    older: 299, archived: 300,
    titles: Array.from({ length: 599 }, (_, i) => i === 0 ? "Auth" : `Audit the homepage ${i}`),
    conversations: Array.from({ length: 40 }, (_, i) => [`Found **saffron** on page ${i}.`]),
};

// On the phone the result is on the newest page. Searching for “on” also
// finds the end of “section” in each prompt, including the earlier one.
export const pagedHistory = { ...history, conversations: history.conversations.map((turn) => ["Earlier reply", ...turn]) };

type Sample = Record<string, number>;
export function median(rows: Sample[]) {
    return Object.fromEntries(Object.keys(rows[0]!).map((k) => [k, +rows.map((r) => r[k]!).sort((a, b) => a - b)[Math.floor(rows.length / 2)]!.toFixed(2)]));
}

// Runs inside the packaged Mac window or a private copy of the built GUI.
export async function desktop(runs: number, stream?: (ws: WebSocket, id: string) => Promise<number[]>, list?: (ws: WebSocket) => Promise<number[]>, machines?: (ws: WebSocket) => Promise<void>, approval?: (ws: WebSocket, id: string) => Promise<number>, plan?: (ws: WebSocket, id: string) => Promise<void>) {
    const shown: string[] = [];
    let calls = 0;
    let openedSession: { ws: WebSocket; id: string } | undefined;
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
        if (typeof data === "string" && data.includes('"method"')) calls++;
        if (typeof data === "string" && data.includes('"session.shown"')) {
            const { params } = JSON.parse(data);
            shown.push(JSON.stringify(params));
            if (params.id) openedSession = { ws: this, id: params.id };
        }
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
        const counts = { rows, firstBurstMs, openShown: opened.length, distinct: new Set(opened).size, calls: calls - startCalls };
        let conversationMs: number | undefined;
        if (stream) {
            const bar = document.querySelector<HTMLInputElement>(".findbar input")!;
            const index = () => /^([123]) of 3$/.exec(document.querySelector(".findbar-count")?.textContent ?? "")?.[1];
            const start = performance.now();
            bar.value = "on";
            bar.dispatchEvent(new Event("input", { bubbles: true }));
            await wait(index);
            conversationMs = performance.now() - start;
            const selected = Number(index());
            document.querySelector<HTMLButtonElement>('.findbar [aria-label="Previous match"]')!.click();
            await wait(() => Number(index()) === (selected === 1 ? 3 : selected - 1));
            document.querySelector<HTMLButtonElement>('.findbar [aria-label="Next match"]')!.click();
            await wait(() => Number(index()) === selected);
        }
        const times = stream && openedSession ? await stream(openedSession.ws, openedSession.id) : undefined;
        const updates = list && openedSession ? await list(openedSession.ws) : undefined;
        const approvalMs = approval && openedSession ? await approval(openedSession.ws, openedSession.id) : undefined;
        if (plan) {
            if (!openedSession) throw new Error("Missing plan connection");
            await plan(openedSession.ws, openedSession.id);
        }
        if (machines) {
            if (!openedSession) throw new Error("Missing machine connection");
            await machines(openedSession.ws);
        }
        result.textContent = JSON.stringify({ ...counts, conversationMs, times, updates, approvalMs });
        result.dataset.status = "ok";
    } catch (error) {
        result.textContent = String(error);
        result.dataset.status = "failed";
    }
    WebSocket.prototype.send = send;
    document.body.append(result);
}

// After opening a search hit, return Home and check the visible Send button
// with one, zero and two models. The measured pair adds and removes a model.
export async function compareModels(runs: number, proposed: boolean, worktree?: () => Promise<number>) {
    const wait = async (selector: string, ready: (b: HTMLButtonElement) => boolean = () => true) => {
        for (let i = 0; i < 500; i++) {
            const b = document.querySelector<HTMLButtonElement>(selector);
            if (b && ready(b)) return b;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`Missing or inactive control: ${selector}`);
    };
    (await wait('.nav-row[title^="New session"]')).click();
    const trigger = await wait(".home .bar-btn.model", (b) => !!b.textContent?.includes("Opus"));
    const worktreeMs = await worktree?.();
    const text = document.querySelector<HTMLTextAreaElement>(".home textarea")!;
    text.focus();
    const started = performance.now();
    text.value = "@guide";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    const item = await wait(".suggest-item", (b) => !!b.textContent?.includes("team guide.md"));
    const fileMs = +(performance.now() - started).toFixed(1);
    item.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    if (text.value !== '@"team guide.md" ') throw new Error("Missing quoted path");
    const prompt = text.value + "Compare";
    text.value = prompt;
    text.dispatchEvent(new Event("input", { bubbles: true }));
    trigger.click();
    const toggle = await wait('button[aria-label="Compare models"]', (b) => !b.disabled);
    const option = (name: string) => wait(`.mp-item-main[title^="Mock ${name}"]`);
    await option("Opus");
    const search = document.querySelector<HTMLInputElement>(".mp-search input")!;
    const find = (query: string) => {
        search.value = query;
        search.dispatchEvent(new Event("input", { bubbles: true }));
    };
    find("snnt");
    await option("Sonnet");
    if (document.querySelector('.mp-item-main[title^="Mock Opus"]')) throw new Error("Model list did not filter");
    find("");
    const opus = await option("Opus"), sonnet = await option("Sonnet");
    const send = await wait(".home .send-btn");
    toggle.click();
    if (!send.disabled) throw new Error("One pick allowed a comparison");
    opus.click();
    if (!send.disabled) throw new Error("Zero picks allowed a send");
    opus.click();
    const rows = [];
    for (let i = 0; i <= runs; i++) {
        const t = performance.now();
        sonnet.click();
        if (send.disabled || !trigger.textContent?.includes("2 models")) throw new Error("Two picks did not enable comparison");
        sonnet.click();
        if (!send.disabled || text.value !== prompt) throw new Error("Lost the comparison or its draft");
        if (i) rows.push({ pairMs: performance.now() - t, fileMs, ...(worktreeMs === undefined ? {} : { worktreeMs }) });
    }
    sonnet.click();
    trigger.click();
    // The mock provider uses a format that cannot carry PDFs. Paste a
    // document as a person would and check the warning and the draft.
    const data = new DataTransfer();
    data.items.add(new File(["%PDF-1.4\n%%EOF"], "brief.pdf", { type: "application/pdf" }));
    text.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData: data }));
    const remove = await wait('button[aria-label="Remove brief.pdf"]');
    if (proposed && (!send.disabled || !document.querySelector(".atts-note")?.textContent?.includes("Mock Opus can't read PDFs"))) {
        throw new Error("Comparison failed to explain an unsupported attachment");
    }
    remove.click();
    if (send.disabled || text.value !== prompt || !trigger.textContent?.includes("2 models")) throw new Error("Removing the file lost the comparison");

    // Outside the timed samples, check the first opening of the sheet. Nothing is sent to a model.
    const write = WebSocket.prototype.send;
    let asked = 0;
    WebSocket.prototype.send = function (message) {
        if (typeof message !== "string" || !message.includes('"runs.start"')) return write.call(this, message);
        const { id, method, params } = JSON.parse(message);
        if (method !== "runs.start") return write.call(this, message);
        if (++asked !== 1 || params.models.length !== 2 || params.text !== prompt || params.confirmPaid) throw new Error("Unexpected comparison");
        const data = JSON.stringify({ id, error: { code: "confirm_paid", message: "Confirm this comparison" } });
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
    };
    try {
        send.click();
        await wait(".run-body", (body) => !!body.textContent?.includes("Confirm this comparison"));
        const cancel = await wait(".dlg-foot button", (b) => b.textContent?.trim() === "Cancel");
        cancel.click();
        await wait(".home .send-btn", (b) => !b.disabled && !document.querySelector(".run-body"));
        if (asked !== 1 || text.value !== prompt || !trigger.textContent?.includes("2 models")) throw new Error("Cancelling lost the comparison");
    } finally {
        WebSocket.prototype.send = write;
    }
    return rows;
}
