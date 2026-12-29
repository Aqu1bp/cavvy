import type { GhFiles, GhList, GhPull, GhPullRow } from "../../src/server/protocol";

// A read-only review in the fixture repository. One open and one resolved thread per file.
export function reviewReply(json: string) {
    if (!json.includes('"github.') && !json.includes('"plugins.logo"')) return;
    const { method, id, params } = JSON.parse(json);
    const sent = (result: unknown) => JSON.stringify({ id, result });
    if (method === "plugins.logo") return sent(null);
    if (!method?.startsWith("github.")) return;
    const author = { login: "fixture" }, repo = "example/one", me = "reviewer";
    const row: GhPullRow = {
        number: 4, title: "Review sample", state: "open", author, head: "topic", base: "main", labels: [],
        added: 100, removed: 0, files: 100, comments: 200, updatedAt: 1700000000000,
    };
    if (method === "github.list" || method === "github.kept") {
        const list: GhList = { repo, base: "main", me, pulls: [row], total: 1 };
        return sent(method === "github.list" ? list : { list });
    }
    if (method === "github.views" && !params.save) return sent([]);
    const path = (i: number) => `file-${i}.ts`;
    if (method === "github.files") {
        const files: GhFiles = {
            headOid: "abc", base: "main", more: 0,
            files: Array.from({ length: row.files }, (_, i) => ({
                path: path(i), status: "added", added: 1, removed: 0,
                hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: [{ t: "add", b: 1, text: "const sample = 1" }] }],
            })),
        };
        return sent(files);
    }
    if (method === "github.pull") {
        const pull: GhPull = {
            ...row, id: "pr-4", url: "https://github.com/example/one/pull/4", body: "", createdAt: row.updatedAt,
            headOid: "abc", baseOid: "def", mine: false, canEdit: false, merge: { status: "ready" }, reviewers: [],
            assignees: [], checkRuns: [], events: [], issues: [], stack: [],
            about: { repo, me, defaultBranch: "main", canWrite: false, methods: ["squash"], method: "squash", autoMerge: false, deletesBranch: false },
            threads: Array.from({ length: row.files * 2 }, (_, i) => ({
                id: `thread-${i}`, path: path(i % row.files), line: 1, side: "new", resolved: i >= row.files,
                outdated: false, canResolve: true,
                comments: [{ id: `reply-${i}`, author, body: `Note ${i}`, at: row.updatedAt, mine: true as const }],
            })),
        };
        return sent(pull);
    }
    throw new Error("Unexpected GitHub action in review check");
}

/** A comment written before its file left the pull request. */
export function savedReview(on: string, cwd: string) {
    const at = { side: "new", line: 1 };
    const comments = [{ id: "draft", path: "gone.ts", start: at, end: at, text: "Check the old file", snippet: "@@ -0,0 +1,1 @@\n+old", created: 1 }];
    return JSON.stringify({ review: { [`${on}\n${cwd}\nexample/one#4`]: { comments } } });
}

export async function checkReview(reply: typeof reviewReply, draft: string, proposed: boolean) {
    localStorage.setItem("cavvy.github.drafts", draft);
    const send = WebSocket.prototype.send;
    let reads = 0, resolved = false, refreshed = false;
    WebSocket.prototype.send = function (message) {
        if (typeof message !== "string" || (!message.includes('"github.') && !message.includes('"plugins.logo"'))) return send.call(this, message);
        const { method, id, params } = JSON.parse(message);
        let data: string | undefined;
        if (method === "github.act" && params.action.do === "resolve" && params.action.thread === "thread-0" && params.action.resolved) {
            resolved = true;
            data = JSON.stringify({ id, result: {} });
        } else data = reply(message);
        if (!data) return send.call(this, message);
        if (method === "github.files") reads++;
        if (method === "github.pull" && resolved) {
            const pull = JSON.parse(data);
            pull.result.threads[0].resolved = true;
            data = JSON.stringify(pull);
            refreshed = true;
        }
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
    };
    const wait = async (selector: string) => {
        for (let i = 0; i < 900; i++) {
            const el = document.querySelector<HTMLElement>(selector);
            if (el) return el;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Missing review element " + selector);
    };
    try {
        (await wait('.nav-row[title^="Search"]')).click();
        const field = await wait(".pal-input input") as HTMLInputElement;
        field.value = "Pull requests";
        field.dispatchEvent(new Event("input", { bubbles: true }));
        const action = [...document.querySelectorAll<HTMLButtonElement>(".pal-row")].find((r) => r.textContent?.includes("Pull requests"));
        if (!action) throw new Error("No pull request action");
        action.click();
        (await wait('.gh-row[aria-label*="Review sample"]')).click();
        const files = await wait('.gh [aria-label="Files, 100"]');
        const start = performance.now();
        files.click();
        await wait('.gh [data-path="file-99.ts"] .rv-file-comments');
        const ms = performance.now() - start;
        const counts = [...document.querySelectorAll(".gh .rv-file-comments")];
        if (reads !== 1 || counts.length !== 100 || counts.some((c) => c.textContent !== "1")) throw new Error("Wrong review counts");
        // Keep a handwritten edit open in a second file while a thread is resolved and refreshed.
        const first = '.gh [data-path="file-0.ts"]', second = '.gh [data-path="file-1.ts"]';
        const card = await wait(second + " .gh-thread");
        (await wait(second + " .gh-thread .gh-said-more")).click();
        await wait('[role="menuitem"]');
        const edit = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.trim() === "Edit");
        if (!edit) throw new Error("Missing Edit");
        edit.click();
        const box = await wait(second + " .gh-thread textarea") as HTMLTextAreaElement;
        box.value = "My unsaved review";
        box.dispatchEvent(new Event("input", { bubbles: true }));
        const resolve = [...document.querySelectorAll<HTMLButtonElement>(first + " .gh-thread button")].find((el) => el.textContent === "Resolve");
        if (!resolve) throw new Error("Missing Resolve");
        resolve.click();
        await wait(first + " .gh-thread[data-resolved]");
        for (let n = 0; n < 250 && !refreshed; n++) await new Promise((r) => setTimeout(r, 10));
        if (!refreshed || document.querySelector(first + " .rv-file-comments")) throw new Error("Thread still counted");
        if (!card.isConnected || !box.isConnected || box.value !== "My unsaved review") throw new Error("Lost edit in another file");
        (await wait('.gh [aria-label="Review"]')).click();
        const submit = await wait('.gh-finish button[type="submit"]') as HTMLButtonElement;
        if (submit.disabled) throw new Error("Review draft not loaded");
        if (proposed) {
            const c = await wait(".gh-finish-comment");
            if (!c.textContent?.includes("gone.ts, line 1") || !c.textContent.includes("Check the old file")) throw new Error("Missing draft");
            (await wait('.gh-finish-comment button')).click();
            await wait('.gh-finish button[type="submit"]:disabled');
            if (!box.isConnected || box.value !== "My unsaved review") throw new Error("Removing an old draft lost another edit");
        }
        (await wait('.gh [aria-label="Review"]')).click();
        (await wait('.gh [aria-label="Close"]')).click();
        return +ms.toFixed(1);
    } finally {
        WebSocket.prototype.send = send;
    }
}
