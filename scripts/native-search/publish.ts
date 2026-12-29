// Both UI tests use an isolated repository without a remote. Supply the same
// protected branch preview and draft. Nothing goes to git or to GitHub.
import type { GitPublishInfo } from "../../src/server/protocol";

export function publishReply(json: string) {
    if (!json.includes('"session.gitPublish') && !json.includes('"session.gitPrText"')) return;
    const { id, method } = JSON.parse(json);
    if (method === "session.gitPublish") throw new Error("Publish is forbidden in the preview check");
    if (method === "session.gitPublishInfo") {
        const result: GitPublishInfo = {
            fingerprint: "a".repeat(64), branch: "review", remote: "origin", target: "review",
            destination: "https://example.invalid/test/review.git", base: "main", protected: true,
            defaultUnknown: false, gh: true, title: "Review notes", body: "Notes for review", hasUpstream: false,
        };
        return JSON.stringify({ id, result });
    }
    if (method === "session.gitPrText") return JSON.stringify({ id, result: { title: "Generated title", body: "Generated body", model: "mock:mock-haiku" } });
}

// The previous check left Changes open. Time from the click to the populated
// form, verify the protection, generate and undo, then dismiss it.
export async function checkPublish(reply: typeof publishReply, runs = 1) {
    const send = WebSocket.prototype.send;
    let reads = 0;
    WebSocket.prototype.send = function (message) {
        const data = typeof message === "string" && reply(message);
        if (!data) return send.call(this, message);
        if (String(message).includes('"session.gitPublishInfo"')) reads++;
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
    };
    const button = (s: string) => [...document.querySelectorAll("button")].find((b) => b.innerText.trim() === s);
    const wait = async (ready: () => unknown, label: string) => {
        for (let i = 0; i < 500; i++) {
            if (ready()) return;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Publish check couldn't find " + label);
    };
    try {
        const times: number[] = [];
        for (let i = 0; i < runs; i++) {
            const open = button("Push…");
            if (!open || open.disabled) throw new Error("Missing Push action");
            const start = performance.now();
            await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => { observer.disconnect(); reject(new Error("No protected branch preview")); }, 8000);
                const observer = new MutationObserver(() => {
                    if (document.querySelector<HTMLInputElement>("#pr-title")?.value !== "Review notes") return;
                    times.push(+(performance.now() - start).toFixed(2));
                    observer.disconnect();
                    clearTimeout(timer);
                    resolve();
                });
                observer.observe(document.body, { childList: true, subtree: true });
                open.click();
            });
            const title = document.querySelector<HTMLInputElement>("#pr-title")!;
            if (!button("Push")?.disabled || !button("Open pull request")?.disabled) throw new Error("Missing branch protection");
            document.querySelector<HTMLInputElement>(".push-facts ~ .git-note input[type=checkbox]")!.click();
            if (button("Open pull request")?.disabled !== false) throw new Error("Still blocked after confirming the destination");
            title.value = "Handwritten";
            title.dispatchEvent(new Event("input", { bubbles: true }));
            button("Generate")!.click();
            await wait(() => title.value === "Generated title", "generated draft");
            button("Undo")!.click();
            if (title.value !== "Handwritten") throw new Error("Lost edited title");
            button("Cancel")!.click();
            await wait(() => !document.querySelector("#pr-title"), "dismissal");
        }
        if (reads !== runs) throw new Error("Unexpected number of publish previews");
        return times;
    } finally {
        WebSocket.prototype.send = send;
    }
}
