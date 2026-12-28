// The branch picked on Home for the next chat's own worktree to start from (state/app.ts, state/actions.ts send): each
// folder's own, sent with the chat, and gone once that chat is made unless another was picked meanwhile. Run against
// the real app store and a fake server by gui-home-start.test.ts.
import assert from "node:assert/strict";
import { Socket } from "../helpers/gui-socket";

const values = new Map<string, string>();
const storage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v), removeItem: (k: string) => void values.delete(k) };
Object.assign(globalThis, {
    window: new EventTarget(),
    document: Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null, querySelectorAll: () => [] }),
    sessionStorage: storage,
    localStorage: storage,
    location: { hash: "", search: "", pathname: "/" },
    requestAnimationFrame: (fn: (at: number) => void) => setTimeout(() => fn(performance.now()), 0),
    cancelAnimationFrame: (n: ReturnType<typeof setTimeout>) => clearTimeout(n),
});
let made = 0;
const asked: { cwd: string; worktree?: { about: string; from?: string } }[] = [];
/** A session being made, held until released. */
let hold: Promise<void> | undefined;
class ServerSocket extends Socket {
    send(raw: string) {
        super.send(raw);
        const { id, method, params } = JSON.parse(raw);
        const reply = (result: unknown) => queueMicrotask(() => this.message({ id, result }));
        if (method === "hello") reply({ startCwd: "/a" });
        else if (method === "session.create") {
            asked.push(params);
            const gone = /^refs\/heads\/(gone.*)$/.exec(params.worktree?.from ?? "")?.[1];
            if (gone) return void queueMicrotask(() => this.message({ id, error: { message: `There's no branch named ${gone} any more.`, code: "bad_base" } }));
            void (hold ?? Promise.resolve()).then(() => reply({ seq: 0, state: { id: `s${++made}`, cwd: params.cwd, busy: false, interactions: [] }, turns: [], agents: [] }));
        }
        else if (method === "sessions.lists") reply({ sessions: [], archived: [], seq: 0 });
        else if (method === "settings.get") reply({});
        else if (["projects.recent", "providers.list", "models.list", "limits.get"].includes(method)) reply([]);
        else reply(null);
    }
}
globalThis.WebSocket = ServerSocket as unknown as typeof WebSocket;
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r)); };

const app = await import("../../gui/src/state/app");
const { send } = await import("../../gui/src/state/actions");
Object.assign(app.rpc, { credentials: async () => ({ url: "ws://test", token: "test" }) });
app.start();
await settle();
Socket.instances.at(-1)!.open();
await settle();

const home = (cwd: string) => { app.setApp("activeId", undefined); app.setApp("homeCwd", cwd); };
const picked = (cwd: string, on?: string) => app.startPicked(cwd, on);
const cards = () => app.toasts.filter((t) => t.level === "error").map((t) => t.message);

// Each folder's own, and each machine's.
home("/a");
const folder = { path: "/a", name: "a", exists: true, git: true, trusted: true, needsTrust: [] };
app.rememberHomeInspection(app.homeKey("/a", undefined), folder);
assert.equal(app.homeOwnOffered(), false);
assert.equal(app.homeStartsFrom(), undefined);
app.rememberHomeInspection(app.homeKey("/a", undefined), { ...folder, ownWorktree: true, project: "/a", worktreeFrom: "origin/main", startMode: "plan" });
assert.equal(app.homeStartsFrom(), "refs/remotes/origin/main");
assert.equal(app.homeStartMode(), "plan");
app.pickStart("/a", undefined, "refs/heads/release");
assert.equal(app.homeStartsFrom(), "refs/heads/release");
app.setHomeInspected(undefined);
app.pickStart("/b", undefined, "refs/heads/develop");
assert.deepEqual([picked("/a"), picked("/b"), picked("/a", "box"), picked("/c")], ["refs/heads/release", "refs/heads/develop", undefined, undefined]);

// Sent from there: it starts the chat's worktree, and the next chat is back to the usual one. The other folder keeps its own.
assert.equal(await send("fix it"), true);
assert.deepEqual(asked.at(-1)!.worktree, { about: "fix it", from: "refs/heads/release" });
assert.deepEqual([picked("/a"), picked("/b")], [undefined, "refs/heads/develop"]);

// Another picked while the first one's worktree is made: that one stays, for the next chat.
home("/a");
app.pickStart("/a", undefined, "refs/heads/one");
let release!: () => void;
hold = new Promise((r) => (release = r));
const sending = send("first");
await settle();
app.pickStart("/a", undefined, "refs/heads/two");
app.setHomeDirect(app.homeKey("/a", undefined));
release();
assert.equal(await sending, true);
hold = undefined;
assert.equal(asked.at(-1)!.worktree!.from, "refs/heads/one");
assert.equal(picked("/a"), "refs/heads/two");
assert.equal(app.homeDirect(), app.homeKey("/a", undefined));

// The folder itself: no worktree, so nothing to start from; then its own again.
home("/a");
assert.equal(await send("in the folder"), true);
assert.equal(asked.at(-1)!.worktree, undefined);
assert.equal(app.homeDirect(), undefined);

// Gone meanwhile: said, nothing sent, and still picked. Picking another takes the card away.
home("/a");
app.pickStart("/a", undefined, "refs/heads/gone");
assert.equal(await send("again"), false);
assert.deepEqual([cards(), picked("/a"), app.app.activeId], [["There's no branch named gone any more."], "refs/heads/gone", undefined]);
app.pickStart("/b", undefined, "refs/heads/main");
assert.equal(cards().length, 1);
app.pickStart("/a", undefined, "refs/heads/release");
assert.deepEqual(cards(), []);

// Two folders' branches gone: each card goes with its own folder's next pick, and one said of both with the last.
const goneIn = async (cwd: string, name: string) => {
    home(cwd);
    app.pickStart(cwd, undefined, `refs/heads/${name}`);
    assert.equal(await send("again"), false);
};
await goneIn("/a", "gone");
await goneIn("/b", "gone-too");
app.pickStart("/a", undefined, "refs/heads/release");
assert.deepEqual(cards(), ["There's no branch named gone-too any more."]);
await goneIn("/a", "gone-too");
app.pickStart("/b", undefined, "refs/heads/main");
assert.deepEqual(cards(), ["There's no branch named gone-too any more."]);
app.pickStart("/a", undefined, "refs/heads/release");
assert.deepEqual(cards(), []);
process.exit(0);
