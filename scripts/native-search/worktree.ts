// The scratch project is on Home. Preview a new worktree and cancel.
// No branch is created and no setup script is requested.
export async function checkWorktree() {
    const wait = async <T>(get: () => T, label: string) => {
        for (let i = 0; i < 500; i++) {
            const value = get();
            if (value) return value as NonNullable<T>;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Worktree check couldn't find " + label);
    };
    const button = (s: string) => [...document.querySelectorAll("button")].find((b) => b.innerText.trim() === s && !b.disabled);
    const field = () => document.querySelector<HTMLInputElement>('#new-worktree-form [aria-label="Branch name"]');
    (await wait(() => document.querySelector<HTMLButtonElement>('[aria-label="Choose worktree"]'), "worktree picker")).click();
    const next = await wait(() => button("New worktree…"), "New worktree");
    const started = performance.now();
    const ms = await new Promise<number>((resolve, reject) => {
        const timeout = setTimeout(() => { observer.disconnect(); reject(new Error("Worktree form not ready")); }, 8000);
        const observer = new MutationObserver(() => {
            const input = field();
            if (!input) return;
            if (!input.value) {
                input.value = "review/notes";
                input.dispatchEvent(new Event("input", { bubbles: true }));
            }
            if (!button("Create")) return;
            observer.disconnect();
            clearTimeout(timeout);
            resolve(performance.now() - started);
        });
        observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled"] });
        next.click();
    });
    if (document.querySelector<HTMLInputElement>("#wt-folder")?.value !== "review-notes") throw new Error("Wrong worktree folder");
    (await wait(() => button("Cancel"), "Cancel")).click();
    await wait(() => !field(), "dismissal");
    return +ms.toFixed(2);
}

// Stop both clients at the ignored-file warning. No real session is archived.
export function archiveReply(json: string) {
    if (!json.includes('"session.archive')) return;
    const { id, method, params } = JSON.parse(json);
    if (method === "session.archiveOffer") return JSON.stringify({ id, result: {
        worktree: { path: "/example/.claude/worktrees/sample", branch: "sample", main: "/example" }, removable: true,
    } });
    if (method !== "session.archive") return;
    if (!params.archived || params.deleteIgnored) throw new Error("Unexpected confirmation in archive check");
    return JSON.stringify({ id, result: params.removeWorktree
        ? { archived: false, ignored: ["keep.tmp"], total: 1, confirm: "shown" }
        : null });
}

export async function checkArchive(reply: typeof archiveReply) {
    const send = WebSocket.prototype.send;
    const calls: string[] = [];
    WebSocket.prototype.send = function (message) {
        const data = typeof message === "string" && reply(message);
        if (!data) return send.call(this, message);
        const { method, params } = JSON.parse(String(message));
        calls.push(method === "session.archiveOffer" ? "offer" : params.removeWorktree ? "preview" : "keep");
        setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data })), 0);
    };
    try {
        const wait = async <T>(read: () => T, name: string) => {
            for (let i = 0; i < 500; i++) {
                const v = read();
                if (v) return v;
                await new Promise((r) => setTimeout(r, 10));
            }
            throw new Error("Missing archive " + name);
        };
        const button = (s: string) => [...document.querySelectorAll<HTMLButtonElement>(".dlg-foot button")].find((e) => e.innerText.trim() === s && !e.disabled);
        const row = await wait(() => document.querySelector<HTMLElement>(".sidebar [data-session-id]"), "row");
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 30, clientY: 120 }));
        (await wait(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((e) => e.innerText.trim() === "Archive"), "menu item")).click();
        await wait(() => button("Archive only") && document.activeElement === button("Archive only"), "default");
        (await wait(() => button("Archive and remove worktree"), "removal")).click();
        await wait(() => button("Delete them and remove") && document.querySelector(".arc-ignored li")?.textContent === "keep.tmp", "warning");
        (await wait(() => button("Archive only"), "keep button")).click();
        await wait(() => !document.querySelector(".arc-ignored"), "dismissal");
        return calls.join(",");
    } finally {
        WebSocket.prototype.send = send;
    }
}

// On Home with a real checkout. Open and close a file after the timed checks.
export async function checkFolderChanges() {
    const wait = async (selector: string, text = "") => {
        for (let i = 0; i < 500; i++) {
            const el = document.querySelector<HTMLElement>(selector);
            if (el && el.innerText.includes(text)) return el;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Missing folder changes " + selector + " " + text);
    };
    if (!document.querySelector(".panel-bar")) (await wait(".panel-btn")).click();
    const tab = await wait(".panel-bar");
    const existing = tab.querySelector<HTMLElement>('[role="tab"][aria-label^="Changes"]');
    if (existing) existing.click();
    else {
        (await wait('.panel-bar [aria-label="Add tab"]')).click();
        (await wait('[role="menuitem"][aria-label="Changes"]')).click();
    }
    const row = await wait('.pc-row[title="context.txt"]');
    if (row.getAttribute("aria-expanded") !== "false") throw new Error("Folder file already open");
    row.click();
    await wait(".pc-diff", "First edit");
    row.click();
    return row.isConnected && row.getAttribute("aria-expanded") === "false" && !document.querySelector(".pc-diff");
}
