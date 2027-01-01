import type { ProviderInfo } from "../../src/server/protocol";

// No CLI, sign-in or keychain access. The one saved variable has a name only.
export function providerReply(json: string) {
    if (!json.includes('"providers.') && !json.includes('"accounts.')) return;
    const { method, id, params } = JSON.parse(json);
    if (!method?.startsWith("providers.") && !method?.startsWith("accounts.")) return;
    const accounts = [{ id: "default", name: "Default", folder: "", managed: true, signedIn: true, plan: "pro" }];
    const provider: ProviderInfo = {
        id: "mock", name: "Sample provider", kind: "agent", configured: true, requiresKey: false,
        agentCli: {
            installed: true, install: "", signIn: "", plan: "Pro", accounts,
            env: [{ name: "SAMPLE_KEY", secret: true }, { name: "COLOR", value: "blue" }],
        },
    };
    if (method === "providers.setKey") {
        if (params.key !== "fixture" || params.provider) throw new Error("Unexpected key in the provider check");
        return JSON.stringify({ id, result: { provider: "sample", masked: "••••" } });
    }
    if (method === "providers.list") return JSON.stringify({ id, result: [provider] });
    if (method === "accounts.list") return JSON.stringify({ id, result: accounts });
    throw new Error("Unexpected provider action in settings check");
}

export async function checkProviders(reply: typeof providerReply, proposed: boolean) {
    const send = WebSocket.prototype.send;
    let saves = 0;
    WebSocket.prototype.send = function (message) {
        const data = typeof message === "string" && reply(message);
        if (!data) return send.call(this, message);
        if (JSON.parse(message as string).method === "providers.setKey") saves++;
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
    };
    const wait = async (selector: string, label?: string) => {
        for (let i = 0; i < 500; i++) {
            const el = Array.from(document.querySelectorAll<HTMLElement>(selector)).find((e) => !label || e.textContent?.trim() === label);
            if (el) return el;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Missing settings element " + (label ?? selector));
    };
    try {
        (await wait('button[aria-label="Settings"]')).click();
        (await wait(".settings-pills button", "Providers")).click();
        // Wait for the fixture list. Showing it can replace the input from
        // the initial list, and a refresh after the save can replace it again.
        await wait('button[aria-label="Sample provider actions"]');
        const field = () => document.querySelector<HTMLInputElement>(".paste input");
        const paste = field();
        if (!paste?.offsetHeight) throw new Error("Missing key entry");
        paste.value = "fixture";
        paste.dispatchEvent(new Event("input", { bubbles: true }));
        const form = paste.form!;
        const submit = () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        submit();
        if (proposed) {
            if (!paste.readOnly) throw new Error("Key entry still editable while saving");
            submit();
        }
        const cleared = () => {
            const input = field();
            return input?.offsetHeight && !input.value && !input.readOnly && !input.matches(":disabled");
        };
        for (let i = 0; i < 500 && !cleared(); i++) await new Promise((r) => setTimeout(r, 10));
        if (saves !== 1 || !cleared()) throw new Error("The quick key save should run once and clear");
        (await wait('button[aria-label="Sample provider actions"]')).click();
        (await wait(".menu-item", "Environment variables…")).click();
        const saved = await wait(".env-value") as HTMLInputElement;
        if (saved.type !== "password" || saved.value || saved.placeholder !== "Saved") throw new Error("Wrong saved value");
        if (proposed) {
            const lock = await wait(".env-lock");
            lock.click();
            if (!document.querySelector(".env-error")) throw new Error("Can lose the saved variable");
            lock.click();
            if (document.querySelector(".env-error") || saved.placeholder !== "Saved") throw new Error("Cannot restore a saved variable");
        }
        (await wait(".env-add")).click();
        const name = document.querySelectorAll<HTMLInputElement>(".env-name")[2]!;
        const value = document.querySelectorAll<HTMLInputElement>(".env-value")[2]!;
        const edit = (text: string) => {
            name.value = text;
            name.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const times = [];
        for (let i = 0; i < 12; i++) {
            const locked = i % 2 === 0;
            const start = performance.now();
            edit(locked ? "EXAMPLE_TOKEN" : "COLOR");
            times.push(performance.now() - start);
            if ((value.type === "password") !== locked || !!document.querySelector(".env-error") === locked)
                throw new Error("Wrong lock or duplicate warning");
        }
        (await wait(".dlg-close")).click();
        (await wait('button[aria-label="Sample provider actions"]')).click();
        (await wait(".menu-item", "Add account…")).click();
        const account = await wait('[aria-label="Account name"]') as HTMLInputElement;
        const folder = await wait('[aria-label="Account folder"]') as HTMLInputElement;
        const attempt = (label: string, path: string) => {
            account.value = label;
            account.dispatchEvent(new Event("input", { bubbles: true }));
            folder.value = path;
            folder.dispatchEvent(new Event("input", { bubbles: true }));
            account.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        };
        attempt("Bad..name", "");
        await wait('.account-form input[aria-label="Account name"][aria-invalid="true"]');
        attempt("Office", "relative");
        await wait('.account-form details[open] input[aria-invalid="true"]');
        if (account.value !== "Office" || folder.value !== "relative") throw new Error("Account draft lost");
        (await wait(".dlg-close")).click();
        (await wait('[aria-label="Close settings"]')).click();
        return +times.slice(2).sort((a, b) => a - b)[5]!.toFixed(3);
    } finally { WebSocket.prototype.send = send; }
}
