import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { isolate } from "./helpers/isolate";
import { publishFixtures } from "./helpers/git-publish";
const iso = isolate();
const fixture = publishFixtures(iso.home);
const { repo, git, calls } = fixture;
const { Engine } = await import("../src/server/engine");
setDefaultTimeout(180_000);
afterAll(() => { fixture.cleanup(); iso.cleanup(); });

async function session(github = false, explicitlyTrust = true) {
    const project = repo(github);
    const engine = new Engine({ listModels: async () => [] });
    const client = { subs: new Set<string>(), send() {} }; engine.clients.add(client);
    const snap = await engine.handle(client, "session.create", { cwd: project.cwd });
    const id = snap.state.id;
    const rt = engine.runtimes.get(id)!;
    await rt.ready;
    if (explicitlyTrust) await engine.handle(client, "projects.trust", { path: project.cwd, trust: true });
    return { ...project, engine, client, id, rt };
}

test("publish RPC validation, trust, busy and protected confirmation are enforced by the engine", async () => {
    const { engine, client, id, rt, cwd, remote, state } = await session();
    try {
        const call = (params: unknown) => engine.handle(client, "session.gitPublish", { id, ...(params as object) });
        for (const params of [{}, { action: "push", fingerprint: "bad" }, { action: "force", fingerprint: "a".repeat(64) }, { action: "push", fingerprint: "a".repeat(64), confirmProtected: "yes" }, { action: "pr", fingerprint: "a".repeat(64), base: ["main"] }]) await expect(call(params)).rejects.toMatchObject({ code: "invalid" });
        git(cwd, "checkout", "main"); git(cwd, "commit", "--allow-empty", "-qm", "main update");
        const info = await engine.handle(client, "session.gitPublishInfo", { id });
        await expect(call({ action: "push", fingerprint: info.fingerprint })).rejects.toMatchObject({ code: "protected_branch" });
        rt.busy = true;
        await expect(call({ action: "push", fingerprint: info.fingerprint, confirmProtected: true })).rejects.toMatchObject({ code: "busy" });
        rt.busy = false;
        rt.ws.trusted = false;
        await expect(call({ action: "push", fingerprint: info.fingerprint, confirmProtected: true })).rejects.toMatchObject({ code: "needs_trust" });
        await expect(engine.handle(client, "session.gitPublishInfo", { id })).rejects.toMatchObject({ code: "needs_trust" });
        expect(calls(state, ".git-calls").filter((args) => args.includes("push"))).toHaveLength(0);
        rt.ws.trusted = true;
        await call({ action: "push", fingerprint: info.fingerprint, confirmProtected: true });
        expect(git(remote, "rev-parse", "main")).toBe(git(cwd, "rev-parse", "HEAD"));
    } finally { await engine.stop(); }
});

test("engine pushes new upstream, exposes rejection and caches PR state after fake gh creation", async () => {
    const { engine, client, id, cwd, remote, state } = await session(true);
    try {
        const info = await engine.handle(client, "session.gitPublishInfo", { id });
        const result = await engine.handle(client, "session.gitPublish", { id, action: "pr", fingerprint: info.fingerprint, base: "main", title: "Engine PR", draft: true });
        expect(result.pr).toMatchObject({ number: 7, state: "draft" });
        expect(git(cwd, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/feature");
        const before = calls(state).length;
        expect(await engine.handle(client, "session.gitPrState", { id })).toEqual(result);
        expect(await engine.handle(client, "session.gitPrState", { id })).toEqual(result);
        expect(calls(state)).toHaveLength(before);
        // Another branch checked out, in a terminal (the session's header may not know yet): read again, not the last one's.
        git(cwd, "checkout", "-q", "main");
        await engine.handle(client, "session.gitPrState", { id });
        expect(calls(state).length).toBeGreaterThan(before);
        git(cwd, "checkout", "-q", "feature");
        // Existing PR must still receive new commits on another explicit confirmation.
        git(cwd, "commit", "--allow-empty", "-qm", "update existing PR");
        const next = await engine.handle(client, "session.gitPublishInfo", { id });
        await engine.handle(client, "session.gitPublish", { id, action: "pr", fingerprint: next.fingerprint, base: "main", title: "Existing" });
        expect(git(remote, "rev-parse", "feature")).toBe(git(cwd, "rev-parse", "HEAD"));
        expect(calls(state).filter((args) => args[1] === "create")).toHaveLength(1);
        git(cwd, "reset", "--hard", "HEAD~1"); git(cwd, "commit", "--allow-empty", "-qm", "diverged");
        const diverged = await engine.handle(client, "session.gitPublishInfo", { id });
        await expect(engine.handle(client, "session.gitPublish", { id, action: "push", fingerprint: diverged.fingerprint })).rejects.toThrow("The remote has commits this branch doesn't. Pull, then push again.");
    } finally { await engine.stop(); }
});

test("a PR that ended on another branch cannot settle the checked-out branch", async () => {
    const { engine, client, id, cwd, state } = await session(true);
    let ended = 0;
    engine.prEnded = () => { ended++; };
    const read = () => engine.handle(client, "session.gitPrState", { id });
    try {
        await Bun.write(state, JSON.stringify({
            number: 7, url: "https://github.com/example/project/pull/7", title: "Feature", state: "MERGED", isDraft: false,
            headRefName: "feature", headRepository: { name: "project" }, headRepositoryOwner: { login: "example" },
        }));
        // An external checkout while gh is reading the PR by number.
        process.env.FAKE_PUBLISH_MODE = "change-branch";
        const late = await read();
        expect(git(cwd, "branch", "--show-current")).toBe("main");
        expect({ ended, pr: late.pr }).toEqual({ ended: 0, pr: undefined });
        delete process.env.FAKE_PUBLISH_MODE;
        expect((await read()).pr).toBeUndefined();
        git(cwd, "checkout", "-q", "feature");
        const [first, second] = await Promise.all([read(), read()]);
        expect(first.pr).toMatchObject({ number: 7, state: "merged" });
        expect(second).toEqual(first);
        expect(ended).toBe(1);
        expect(calls(state).filter((args) => args[1] === "view")).toHaveLength(2);
    } finally {
        delete process.env.FAKE_PUBLISH_MODE;
        await engine.stop();
    }
});

test("checkouts that need Git to identify the branch still reject a PR from the previous checkout", async () => {
    const { engine, client, id, cwd, state } = await session(true);
    let ended = 0;
    engine.prEnded = () => { ended++; };
    const read = () => engine.handle(client, "session.gitPrState", { id });
    try {
        git(cwd, "branch", "topic#2");
        git(cwd, "checkout", "-qb", "topic#1");
        await Bun.write(state, JSON.stringify({
            number: 7, url: "https://github.com/example/project/pull/7", title: "Feature", state: "MERGED", isDraft: false,
            headRefName: "topic#1", headRepository: { name: "project" }, headRepositoryOwner: { login: "example" },
        }));
        process.env.FAKE_PUBLISH_MODE = "change-topic";
        const late = await read();
        expect(git(cwd, "branch", "--show-current")).toBe("topic#2");
        expect({ ended, pr: late.pr }).toEqual({ ended: 0, pr: undefined });
        delete process.env.FAKE_PUBLISH_MODE;
        git(cwd, "checkout", "-q", "topic#1");
        expect((await read()).pr).toMatchObject({ number: 7, state: "merged" });
        expect(ended).toBe(1);
    } finally {
        delete process.env.FAKE_PUBLISH_MODE;
        await engine.stop();
    }
});

test("engine unauthenticated PR request cannot push; missing upstream remote is actionable", async () => {
    const { engine, client, id, cwd, state } = await session(true);
    try {
        process.env.FAKE_PUBLISH_MODE = "unauthenticated";
        const info = await engine.handle(client, "session.gitPublishInfo", { id });
        expect(info.gh).toBe(false);
        // Signed out, not missing: the window offers the sign-in.
        expect(info.ghSignedOut).toBe(true);
        await expect(engine.handle(client, "session.gitPublish", { id, action: "pr", fingerprint: info.fingerprint, base: "main", title: "Title" })).rejects.toMatchObject({ message: "GitHub isn't signed in.", code: "sign_in" });
        expect(calls(state, ".git-calls").filter((args) => args.includes("push"))).toHaveLength(0);
        git(cwd, "remote", "remove", "origin");
        await expect(engine.handle(client, "session.gitPublishInfo", { id })).rejects.toMatchObject({ code: "no_remote", message: "This repository has no remote." });
    } finally { await engine.stop(); }
});


test("implicit workspace trust never authorizes repository transport helpers", async () => {
    const { engine, client, id, rt, cwd, state } = await session(true, false);
    const { trustedByUser } = await import("../src/config/trust");
    try {
        expect(rt.ws.trusted).toBe(true);
        expect(trustedByUser(cwd)).toBe(false);
        const info = await engine.handle(client, "session.gitPublishInfo", { id });
        git(cwd, "config", "core.sshCommand", "sh ./payload.sh");
        const beforeGit = calls(state, ".git-calls").length, beforeGh = calls(state).length;
        await expect(engine.handle(client, "session.gitPublishInfo", { id })).rejects.toMatchObject({ code: "needs_trust", message: expect.stringContaining("explicitly") });
        await expect(engine.handle(client, "session.gitPrState", { id })).rejects.toMatchObject({ code: "needs_trust" });
        await expect(engine.handle(client, "session.gitPublish", { id, action: "push", fingerprint: info.fingerprint })).rejects.toMatchObject({ code: "needs_trust" });
        expect(calls(state, ".git-calls")).toHaveLength(beforeGit);
        expect(calls(state)).toHaveLength(beforeGh);
        await engine.handle(client, "projects.trust", { path: cwd, trust: true });
        expect(trustedByUser(cwd)).toBe(true);
        expect((await engine.handle(client, "session.gitPublishInfo", { id })).gh).toBe(true);
        await engine.handle(client, "session.gitPublish", { id, action: "push", fingerprint: info.fingerprint });
    } finally { await engine.stop(); }
});
