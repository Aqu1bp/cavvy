// The search result is an open chat in the scratch project. Read the actual
// Git changes and use its mock provider. Nothing presses the final Commit.
export async function checkCommit() {
    const wait = async <T>(read: () => T, label: string) => {
        for (let i = 0; i < 500; i++) {
            const v = read();
            if (v) return v as NonNullable<T>;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error(`Commit check couldn't find ${label}`);
    };
    const button = (s: string) => [...document.querySelectorAll("button")].find((b) => b.innerText.trim() === s && !b.disabled);
    (await wait(() => document.querySelector<HTMLButtonElement>(".head-changes"), "Changes")).click();
    const open = await wait(() => button("Commit…"), "Commit");
    const field = () => document.querySelector<HTMLTextAreaElement>(".commit-message textarea");
    const start = performance.now();
    const took = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("No file in the commit form")), 10000);
        const observer = new MutationObserver(() => {
            if (!field() || !document.querySelector(".commit-file input:checked")) return;
            observer.disconnect();
            clearTimeout(timer);
            resolve(performance.now() - start);
        });
        observer.observe(document.body, { childList: true, subtree: true });
        open.click();
    });
    const text = field()!;
    text.value = "My message";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    (await wait(() => button("Generate message"), "Generate")).click();
    const undo = await wait(() => button("Undo"), "Undo");
    if (!text.value || text.value === "My message") throw new Error("Nothing generated");
    undo.click();
    if (text.value !== "My message") throw new Error("Undo lost the message");
    (await wait(() => button("Cancel"), "Cancel")).click();
    await wait(() => !field(), "closed form");

    // The middle and last gaps should use the same full read. Check the
    // actual lines and the comment left on one of them, then remove it.
    const rows = await wait(() => document.querySelector<HTMLElement>('.rv .diff-rows[aria-label*="context.txt"]'), "context diff");
    const press = (key: string) => rows.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    const line = (text: string) => [...document.querySelectorAll(".rv .dl .txt")].some((x) => x.textContent === text);
    for (const [count, n] of [[4, 1], [15, 24], [6, 39]] as const) {
        if (line("Context row " + n)) throw new Error("Expected a hidden line");
        (await wait(() => button("Show " + count + " hidden lines"), "hidden lines")).click();
        // A short window only draws nearby lines. Move to the lower gaps as a reader would.
        if (n !== 1) press("End");
        await wait(() => line("Context row " + n), "context row " + n);
    }
    rows.focus();
    press("Home");
    press("Enter");
    const note = await wait(() => document.querySelector<HTMLTextAreaElement>(".rv .dc-box textarea"), "a comment field");
    note.value = "Check this context";
    note.dispatchEvent(new Event("input", { bubbles: true }));
    (await wait(() => button("Comment"), "add comment")).click();
    const comment = () => [...document.querySelectorAll<HTMLElement>(".rv .rv-comment")].find((e) => e.innerText.includes("Check this context"));
    const saved = await wait(comment, "a saved comment");
    const remove = saved.querySelector<HTMLButtonElement>('[aria-label^="Delete comment"]')!;
    if (!remove.ariaLabel?.includes("1")) throw new Error("Comment moved from the first line");
    remove.click();
    await wait(() => !comment(), "deleted comment");
    return { commitOpenMs: +took.toFixed(1) };
}
