import type { GitBranchList } from "../../src/server/protocol";

// Both clients get one list from the fixture. Keep it independent of the
// checkout on the runner. The first 100 local branches have other worktrees.
export function branchReply(json: string, mine = false) {
    if (mine && json.includes('"session.gitPrState"')) {
        const { id } = JSON.parse(json);
        return JSON.stringify({ id, result: { pr: { number: 17, title: "In progress", url: "https://github.com/example/one/pull/17", state: "open", checks: 2 } } });
    }
    if (!json.includes('"git.')) return;
    const { id, method } = JSON.parse(json);
    if (["git.switch", "git.createBranch", "git.prWorktree"].includes(method)) throw new Error("Unexpected checkout in branch check");
    if (method === "git.pullRequests") return JSON.stringify({ id, result: {
        repo: "example/one", prs: [{ number: 42, title: "Local fix", author: "tester", branch: "topic" }, { number: 4, title: "Earlier", author: "tester", branch: "other" }],
    } });
    if (method !== "git.branches") return;
    const result: GitBranchList = {
        current: "main",
        local: [
            { name: "main", upstream: "origin/main" },
            ...Array.from({ length: 100 }, (_, i) => ({ name: `work-${i}`, worktree: `/example/work-${i}` })),
            ...Array.from({ length: 199 }, (_, i) => ({ name: `topic-${i}` })),
        ],
        remote: [{ name: "origin/main" }, { name: "origin/release" }],
    };
    return JSON.stringify({ id, result });
}

export async function checkBranches(reply: typeof branchReply, proposed: boolean) {
    const send = WebSocket.prototype.send;
    let reads = 0;
    WebSocket.prototype.send = function (message) {
        const data = typeof message === "string" && reply(message, true);
        if (!data) return send.call(this, message);
        if (String(message).includes('"git.branches"')) reads++;
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
    };
    const wait = async (ready: () => unknown) => {
        for (let i = 0; i < 500; i++) {
            if (ready()) return;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Branch dialog didn't settle");
    };
    try {
        const chip = document.querySelector<HTMLButtonElement>(".main-branch");
        if (!chip) throw new Error("Missing branch chip");
        const labels = () => [...document.querySelectorAll(".branch-dialog .pal-label")].map((el) => el.textContent);
        const start = performance.now();
        const openMs = await new Promise<number>((resolve, reject) => {
            const timer = setTimeout(() => { observer.disconnect(); reject(new Error("Branch list didn't open")); }, 8000);
            const observer = new MutationObserver(() => {
                if (!labels().includes("work-99")) return;
                observer.disconnect();
                clearTimeout(timer);
                resolve(performance.now() - start);
            });
            observer.observe(document.body, { childList: true, subtree: true });
            chip.click();
        });
        await wait(() => labels().includes("Pull request #17"));
        const all = labels();
        if (all.includes("origin/main") || !all.includes("origin/release") || !document.querySelector(".branch-dialog .pal-row:disabled")) throw new Error("Wrong branch list");
        const input = document.querySelector<HTMLInputElement>(".branch-dialog input")!;
        const times: number[] = [];
        for (let i = 0; i < 11; i++) {
            input.value = i % 2 ? "work" : "work-";
            const at = performance.now();
            input.dispatchEvent(new Event("input", { bubbles: true }));
            times.push(performance.now() - at);
            const rows = labels();
            if (rows.includes("Pull request #17")) throw new Error("Unrelated pull request in filtered branches");
            if (rows.length !== 101 || rows[0] !== "work-0" || rows[99] !== "work-99") throw new Error("Wrong worktree matches");
        }
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await wait(() => !document.querySelector(".branch-dialog"));
        if (reads !== 1) throw new Error("Branches reloaded while typing");
        // The command palette loads the PR picker separately from the title bar.
        document.querySelector<HTMLButtonElement>('.nav-row[title^="Search"]')!.click();
        await wait(() => document.querySelector(".pal-input input"));
        const type = (value: string) => {
            const field = document.querySelector<HTMLInputElement>(".pal-input input")!;
            field.value = value;
            field.dispatchEvent(new Event("input", { bubbles: true }));
        };
        type("Work on a pull request");
        const action = [...document.querySelectorAll<HTMLButtonElement>(".pal-row")].find((r) => r.textContent?.includes("Work on a pull request"));
        if (!action) throw new Error("Missing PR action");
        action.click();
        await wait(() => labels().includes("#42 Local fix"));
        type("#4");
        if (proposed && document.querySelector(".branch-dialog .pal-row[data-active] .pal-label")?.textContent !== "#4 Earlier") throw new Error("Wrong default PR");
        type("https://github.com/example/two/pull/42");
        if (proposed && (labels().includes("#42 Local fix") || document.querySelector(".branch-dialog .pal-head") || !document.querySelector(".branch-dialog")?.textContent?.includes("example/two"))) throw new Error("Wrong PR repository");
        document.querySelector(".branch-dialog input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await wait(() => !document.querySelector(".branch-dialog"));
        return { openMs: +openMs.toFixed(1), branchKeyMs: +times.slice(1).sort((a, b) => a - b)[5]!.toFixed(2) };
    } finally {
        WebSocket.prototype.send = send;
    }
}
