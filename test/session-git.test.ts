// The folder stays reserved until the work that may change it settles.
import { expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";

isolate();
const { SessionGit } = await import("../src/server/session-git");
const { Session } = await import("../src/agent/session");

function fixture() {
    const cwd = tempDir();
    const state = { closed: false, restoring: false, refreshed: 0 };
    const git = new SessionGit({
        session: Session.create(cwd, { persist: false }), cwd,
        closed: () => state.closed, restoring: () => state.restoring, trusted: () => false, settled: () => true,
        claims: { owned: async () => [], madeNow: async () => [], isHome: () => false, refresh: () => { state.refreshed++; } },
        turnSnapshots: () => undefined, yieldIdleCompaction: async () => {}, branchMoved() {}, prEnded() {},
        hasModel: () => false, settings: () => ({}), ready: async () => {},
        smallTarget: async () => { throw new Error("no model"); },
        complete: async () => "", oneOffRefused: () => undefined, failed() {},
    });
    return { state, git };
}

test("a rejected checkout releases its hold and refreshes the branch before another turn starts", async () => {
    const { git, state } = fixture();
    const work = Promise.withResolvers<void>();
    const done = git.hold(work.promise);
    expect(git.pending).toBe(work.promise);
    expect(() => git.checkCommitting()).toThrow("Wait for the commit");
    expect(state.refreshed).toBe(0);
    work.reject(new Error("checkout failed"));
    await expect(done).rejects.toThrow("checkout failed");
    expect(git.pending).toBeUndefined();
    expect(git.busy).toBe(false);
    expect(state.refreshed).toBe(1);
    state.restoring = true;
    expect(() => git.checkCommitting()).toThrow("files to be restored");
    state.closed = true;
    await git.hold(Promise.resolve());
    expect(state.refreshed).toBe(1);
});

test("an untrusted folder offers no pull request and can't start a commit", async () => {
    const { git } = fixture();
    expect(await git.prState()).toEqual({});
    await expect(git.commit(["file"], "subject")).rejects.toThrow("Trust this folder");
    expect(git.busy).toBe(false);
    await expect(git.branchName("subject")).rejects.toThrow("Set a small model");
});
