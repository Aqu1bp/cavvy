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
