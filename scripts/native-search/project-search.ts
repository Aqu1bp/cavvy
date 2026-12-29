// The test repository contains an untracked "team guide.md". Search through
// the session connection, exercise the toggle and wait for the new result.
export async function checkProjectSearch() {
    const wait = async (ready: () => unknown, label: string) => {
        for (let i = 0; i < 800; i++) {
            if (ready()) return;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Missing project search " + label);
    };
    document.querySelector<HTMLButtonElement>('.nav-row[title^="Search"]')!.click();
    await wait(() => document.querySelector(".pal-input input"), "palette");
    const type = (value: string) => {
        const el = document.querySelector<HTMLInputElement>(".pal-input input")!;
        el.value = value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
    };
    type("Search in project");
    const action = [...document.querySelectorAll<HTMLButtonElement>(".pal-row")].find((r) => r.textContent?.includes("Search in project"));
    if (!action) throw new Error("No project search action");
    action.click();
    await wait(() => document.querySelector(".finder .pal-input input"), "field");
    const input = document.querySelector<HTMLInputElement>(".finder .pal-input input")!;
    const hits = () => document.querySelectorAll(".finder .ff-hit");
    const start = performance.now();
    // A large synthetic answer starts with two hits in the same file. No filesystem changes.
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (message) {
        const call = typeof message === "string" && message.includes('"fs.search"') && JSON.parse(message);
        if (call?.method !== "fs.search" || call.params.query !== "sample") return send.call(this, message);
        const hit = (line: number) => ({ line, preview: { text: "sample", ranges: [[0, 6]] } });
        const files = Array.from({ length: 999 }, (_, i) => ({ path: `src/${i}.ts`, hits: i === 0 ? [hit(1), hit(2)] : [hit(1)] }));
        const data = JSON.stringify({ id: call.id, result: { files, matches: 1000, via: "rg" } });
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
    };
    try {
        type("sample");
        await wait(() => hits().length === 1000, "large sample");
    } finally { WebSocket.prototype.send = send; }
    const largeMs = performance.now() - start;
    for (const [key, row] of [["ArrowUp", 999], ["ArrowDown", 0], ["ArrowDown", 1], ["ArrowDown", 2]] as const) {
        input.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true }));
        if (!hits()[row]?.hasAttribute("data-active")) throw new Error("Failed to select hit " + row);
    }
    const at = performance.now();
    for (const q of ["t", "te", "tea", "team", "team g", "team gu", "team gui", "team guid", "team guide"]) type(q);
    const typed = performance.now();
    await wait(() => document.querySelector(".finder .ff-hit mark")?.textContent === "Team guide", "highlight");
    const found = performance.now();
    if (hits().length !== 1 || document.querySelector(".finder .ff-name")?.textContent !== "team guide.md") throw new Error("Wrong file");
    document.querySelector<HTMLButtonElement>('.finder button[aria-label="Match case"]')!.click();
    await wait(() => document.querySelector(".finder .pal-empty")?.textContent === "No results", "case-sensitive count");
    type("Team guide");
    await wait(() => hits().length === 1, "case-sensitive hit");
    // A modifier Enter during the delay should attach the file from the answer to this query.
    type("Team guid");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
    await wait(() => [...document.querySelectorAll<HTMLTextAreaElement>(".composer-field textarea")].some((el) => el.value.includes('@"team guide.md"')), "queued mention");
    await wait(() => !document.querySelector(".finder .pal-input input"), "dismissal");
    // Outside all timed samples, edit and discard the fixture's file through the tree.
    const button = (label: string) => document.querySelector<HTMLButtonElement>(`.ft-panel button[aria-label="${label}"]`);
    const panel = document.querySelector<HTMLButtonElement>(".panel-btn");
    const hidden = !document.querySelector(".panel-bar");
    if (hidden) panel?.click();
    await wait(() => document.querySelector(".panel-bar"), "panel");
    document.querySelector<HTMLButtonElement>('.panel-bar [aria-label="Add tab"]')!.click();
    const pick = () => document.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Files"]');
    await wait(pick, "Files tab");
    pick()!.click();
    const guide = () => document.querySelector<HTMLButtonElement>('.ft-entry[title="team guide.md"]');
    await wait(guide, "team guide");
    guide()!.click();
    await wait(() => button("Edit file"), "edit action");
    button("Edit file")!.click();
    const edit = () => document.querySelector<HTMLTextAreaElement>(".ft-editor");
    await wait(() => edit()?.value.includes("Team guide"), "project file draft");
    edit()!.value = "Temporary text";
    edit()!.dispatchEvent(new Event("input", { bubbles: true }));
    const press = (selector: string, name: string) => [...document.querySelectorAll<HTMLButtonElement>(selector)].find((b) => b.textContent?.trim() === name);
    press(".ft-panel button", "Cancel")!.click();
    await wait(() => press(".dlg-foot button", "Discard"), "discard confirmation");
    press(".dlg-foot button", "Discard")!.click();
    await wait(() => !edit() && document.querySelector(".fv-md h1")?.textContent === "Team guide", "original file");
    if (hidden) panel?.click();
    return { largeMs: +largeMs.toFixed(1), typingMs: +(typed - at).toFixed(1), projectSearchMs: +(found - typed).toFixed(1) };
}
