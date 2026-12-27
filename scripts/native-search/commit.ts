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
    return { commitOpenMs: +took.toFixed(1) };
}
