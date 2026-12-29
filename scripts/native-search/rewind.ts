// The selected search result is a real session with no tracked file edits.
// Check the preview and back out without changing the history other probes use.
export async function checkRewind() {
    const wait = async <T>(read: () => T, name: string) => {
        for (let i = 0; i < 800; i++) {
            const value = read();
            if (value) return value;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("Missing rewind " + name);
    };
    const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>(".rw button")].find((b) => b.innerText.trim() === name);
    (await wait(() => document.querySelector<HTMLButtonElement>('[aria-label="Session actions"]'), "menu")).click();
    (await wait(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((e) => e.innerText.trim() === "Rewind…"), "action")).click();
    const row = await wait(() => document.activeElement?.closest<HTMLButtonElement>(".rw-item"), "focused prompt");
    const ms = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => { observer.disconnect(); reject(new Error("No rewind preview")); }, 10000);
        const observer = new MutationObserver(() => {
            if (button("Conversation only")?.disabled !== false) return;
            observer.disconnect();
            clearTimeout(timer);
            resolve(performance.now() - start);
        });
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
        const start = performance.now();
        row.click();
    });
    if (!button("Restore both")?.disabled || !button("Code only")?.disabled) throw new Error("Offered to restore files when there are none");
    button("Cancel")!.click();
    await wait(() => !document.querySelector(".rw-item"), "dismissal");
    return +ms.toFixed(2);
}
