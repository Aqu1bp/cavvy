// What test/gui-worktree-error.test.ts runs, with Solid's browser build: its effects run there.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { RpcError } from "../../gui/src/lib/rpc";

Object.assign(globalThis, {
    window: new EventTarget(),
    document: Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", documentElement: { dataset: {}, style: { setProperty() {} } } }),
});
const { homeDirect, homeKey, setHomeInspected, rpc, runToastAction, setApp, setHomeDirect, toast, toasts, dismissToast } = await import("../../gui/src/state/app");
const { send } = await import("../../gui/src/state/actions");

const failed = "Couldn't make a worktree: Git says no";
let call: ReturnType<typeof spyOn>;
/** What making a worktree of each folder fails with (`failed` where nothing's said). */
let why: Record<string, string> = {};

beforeEach(() => {
    call = spyOn(rpc, "call").mockImplementation((async (method: string, params: { cwd: string }) => {
        if (method === "session.create") throw new RpcError(why[params.cwd] ?? failed, "worktree_failed");
        return null;
    }) as never);
    setApp({ activeId: undefined, homeCwd: "/p/one" });
    setHomeDirect(undefined);
    setHomeInspected(undefined);
    why = {};
});

afterEach(() => {
    call.mockRestore();
    setApp({ activeId: undefined, homeCwd: undefined });
    setHomeDirect(undefined);
    while (toasts.length) dismissToast(toasts[0]!.id);
});

const shown = () => toasts.map((t) => t.message);
const creates = () => call.mock.calls.filter(([m]) => m === "session.create").length;

test("it stays on that Home, and goes when another folder or a session is shown", async () => {
    expect(await send("fix it")).toBe(false);
    expect(shown()).toEqual([failed]);
    toast("Something else", "error");
    setApp("homeCwd", "/p/two");
    expect(shown()).toEqual(["Something else"]);

    setApp("homeCwd", "/p/one");
    await send("fix it");
    expect(shown()).toEqual(["Something else", failed]);
    setApp("activeId", "s1");
    expect(shown()).toEqual(["Something else"]);
});

test("it goes when the folder itself is picked, by its button or in the Branch menu", async () => {
    await send("fix it");
    await runToastAction(toasts[0]!.id);
    expect(homeDirect()).toBe(homeKey("/p/one", undefined));
    expect(shown()).toEqual([]);

    setHomeDirect(undefined);
    await send("fix it");
    expect(shown()).toEqual([failed]);
    setHomeDirect(homeKey("/p/one", undefined));
    expect(shown()).toEqual([]);
});

test("sent again it's gone while the worktree is made, and back, once, if that fails too", async () => {
    await send("fix it");
    const again = send("fix it");
    await Promise.resolve();
    expect(creates()).toBe(2);
    expect(shown()).toEqual([]);
    await again;
    expect(toasts.map((t) => [t.message, t.count])).toEqual([[failed, 1]]);
});

test("told of it in another session, it's there until they've been back to that Home", async () => {
    const sending = send("fix it");
    setApp("activeId", "s1");
    await sending;
    expect(shown()).toEqual([failed]);
    setApp("activeId", undefined);
    expect(shown()).toEqual([failed]);
    setApp("activeId", "s1");
    expect(shown()).toEqual([]);
});

test("each is its own Home's: a chat started in another folder leaves it, whatever that one comes to", async () => {
    why = { "/p/two": "Couldn't make a worktree: the disk is full" };
    const sending = send("fix it");
    setApp("activeId", "s1");
    await sending;
    // Told of it there, and a chat in another folder fails too before they've been back.
    setApp({ activeId: undefined, homeCwd: "/p/two" });
    await send("fix that");
    expect(shown()).toEqual([failed, why["/p/two"]!]);
    setApp("homeCwd", "/p/one");
    expect(shown()).toEqual([failed]);
    setApp("activeId", "s1");
    expect(shown()).toEqual([]);
});

test("a chat works where Home says: in the folder whose branch it names, for none is offered; else it asks for its own", async () => {
    const asked = async () => (await send("fix it"), (call.mock.calls.filter(([m]) => m === "session.create").at(-1)![1] as { worktree?: unknown }).worktree !== undefined);
    const key = homeKey("/p/one", undefined);
    expect(await asked()).toBe(true);
    setHomeInspected({ key, git: true, own: true });
    expect(await asked()).toBe(true);
    // Not a repository when Home looked: it names no branch, and the server says what it is now.
    setHomeInspected({ key, git: false, own: false });
    expect(await asked()).toBe(true);
    setHomeInspected({ key, git: true, own: false });
    expect(await asked()).toBe(false);
});
