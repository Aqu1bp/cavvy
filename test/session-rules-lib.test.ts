// The session rules in gui/src/lib on their own, for a front end that isn't the desktop's. The desktop's use of them
// is drawn in gui-session-rules, gui-commit-dialog, gui-publish-dialog, gui-limit-card, gui-rewind-words and gui-suggest*.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { busyNotIdle, stoppedUnread } from "../gui/src/lib/session-status";
import { commitBlocked } from "../gui/src/lib/commit";
import { branchNameSource, commitWarning, defaultBranch, publishBlocked } from "../gui/src/lib/commit-dialog";
import { latestForkAnchor } from "../gui/src/lib/fork";
import { limitCardLive, limitOffers } from "../gui/src/lib/limits";
import { changedLabel, filesHeading, noFilesLine, onlyOwnEdits } from "../gui/src/lib/rewind-words";
import { startProblem } from "../gui/src/lib/suggestions";

const idle = { label: "Compacting while idle", since: 0, idle: true };

test("busy, unless all that runs is a compaction started while idle", () => {
    expect([busyNotIdle(undefined), busyNotIdle({ busy: false }), busyNotIdle({ busy: true }), busyNotIdle({ busy: true, activity: idle }), busyNotIdle({ busy: true, activity: { label: "Thinking", since: 0 } })]).toEqual([false, false, true, false, true]);
});

test("commit and publish: why not, what's warned of, what a new branch is named from", () => {
    const s = (o: object = {}) => ({ state: { busy: false, queued: [], interactions: [], shells: [], trusted: true, ...o }, agents: [] });
    expect(commitBlocked(s({ busy: true, activity: idle }))).toBeUndefined();
    expect(publishBlocked(commitBlocked(s({ busy: true })))).toBe("Wait for the session's responses, questions, shells, and tasks to finish before publishing.");
    expect(publishBlocked(commitBlocked(s({ trusted: false })))).toBe("Trust this folder before publishing: Git transports can run configured programs.");
    expect(publishBlocked(undefined)).toBeUndefined();
    expect([defaultBranch({ defaultBase: "origin/trunk" }), defaultBranch({ head: { branch: "master" } } as never), defaultBranch({ head: { branch: "dev" } } as never)]).toEqual(["trunk", "master", undefined]);
    expect([commitWarning(undefined), commitWarning({ head: { branch: "main" } } as never), commitWarning({ head: { branch: "dev" }, defaultBase: "origin/main" } as never)]).toEqual(["This commit won't be on a branch.", "This is the default branch.", undefined]);
    expect([branchNameSource("fix: a\nb", undefined), branchNameSource(" ", { state: { title: "T" }, turns: [] }), branchNameSource("", { state: {}, turns: [{}, { prompt: { text: "p" } }] } as never)]).toEqual(["fix: a", "T", "p"]);
});

test("a fork's default turn, and the sessions a restart leaves unread", () => {
    expect(latestForkAnchor([{ id: "a", status: "done", prompt: { index: 0, text: "one" } }, { id: "b", status: "running", prompt: { index: 1, text: "two" } }] as never)).toEqual({ index: 0, text: "one", turn: "a" });
    expect(latestForkAnchor([])).toBeUndefined();
    const row = (id: string, status = "idle") => ({ id, status, stopped: true, updatedAt: 10_000 }) as never;
    expect(stoppedUnread([row("a"), row("b"), row("open")], () => [row("a", "running"), row("b", "running"), row("open", "running")], (id) => (id === "b" ? 1_000 : undefined), "open")).toEqual([["a", 8_499]]);
});

test("a limit card's offers in one go", () => {
    const accounts = [{ id: "default", name: "Default", signedIn: true }, { id: "work", name: "Work", signedIn: true }, { id: "old", name: "Old", signedIn: false }] as never[];
    const card = { provider: "codex", accountId: "default", resetsAt: 2_000, latest: true };
    const state = { accounts: {}, model: { provider: "codex" }, busy: false } as never;
    expect(limitOffers(card, state, accounts, 1_000)).toEqual({ accounts: [accounts[1]], resume: { label: "Continue after the limit resets", title: "Pick up where it left off once the limit resets" }, switchWaits: false });
    expect(limitOffers({ ...card, resume: "r" }, { ...(state as object), busy: true } as never, accounts, 3_000)).toEqual({ accounts: [], resume: { label: "Don't continue", title: "Wait for your next message instead" }, switchWaits: true });
    expect(limitOffers({ ...card, latest: false }, state, accounts, 1_000)).toEqual({ accounts: [], switchWaits: false });
    // The clock is read only once the rest holds.
    let asked = 0;
    expect(limitCardLive({ ...card, latest: false }, state, () => ++asked)).toBe(false);
    expect(asked).toBe(0);
});

test("rewind wording and a start's problem", () => {
    expect(changedLabel({ index: 0, text: "", tracked: true, files: 2, backends: ["Codex"] } as never)).toBe("2 files changed · Codex changes not tracked");
    expect(onlyOwnEdits("Busy.", ["Codex"], true)).toBe("Busy: only Cavvy's edits can be restored. Use git for Codex's.");
    expect(filesHeading({ restore: [{}], more: 1, whole: false, forked: false } as never)).toBe("Cavvy changed 2 files since then:");
    expect(noFilesLine({ tracked: false } as never)).toBe("File changes from then can't be undone.");
    expect(startProblem(new Error("x"), { on: "box", cwd: "/p", model: "a:b" }, [], "box")).toEqual({ message: "box didn't answer.", retry: true });
});

test("the shared rules import nothing of Solid, the app's state or its components", () => {
    const seen = new Set<string>();
    const walk = (file: URL) => {
        if (seen.has(file.pathname)) return;
        seen.add(file.pathname);
        for (const [, from] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s[^;]*?from\s+"([^"]+)";/gm)) {
            expect(`${file.pathname.split("/gui/src/")[1]} imports ${from}`).not.toMatch(/ imports (solid-js|lucide|.*\/state\/|.*\/components\/)/);
            if (from!.startsWith(".")) walk(new URL(`${from}.ts`, file));
        }
    };
    for (const f of ["session-status", "commit", "commit-dialog", "fork", "limits", "rewind-words", "suggestions"]) walk(new URL(`../gui/src/lib/${f}.ts`, import.meta.url));
    expect(seen.size).toBeGreaterThan(7);
});
