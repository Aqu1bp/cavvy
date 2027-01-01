// A conversation gone back to on the phone is there at once, as it was last seen, whether its machine answers or not;
// what came since follows.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

let machine: Awaited<ReturnType<typeof startMachine>>;
let phone: ReturnType<typeof startPhone>;
let session = "";
beforeAll(async () => {
    machine = await startMachine();
    session = machine.session;
}, 60_000);
afterAll(() => (phone?.end(), machine?.stop()));

const s = () => phone.views.get("s");
const text = () => JSON.stringify((s()?.turns ?? []).map((t: string) => phone.views.get(t)?.rows));
/** The app started (again), on what it kept, and its session's screen. */
async function start(o: { away?: boolean } = {}) {
    phone?.end();
    phone = startPhone(machine, { storage: phone?.storage, kept: phone?.kept, ...o });
    phone.tell("open", "s", "session", JSON.stringify({ id: session }));
    await until(() => phone.views.get("list")?.rows?.some((r: any) => r.id === session));
}
const see = () => { for (const t of s().turns) phone.tell("open", t, "turn", JSON.stringify({ session, turn: t })); };
const kept = () => { const t = phone.kept.get(`Mac/${session}`); return t && JSON.parse(t); };
const open = () => void phone.run("activate", { id: session }).catch(() => undefined);

test("what's looked at is kept, and shown with its machine away; what came since follows once it's back", async () => {
    await start();
    open();
    await until(() => s()?.turns?.length === 1 && !s().busy);
    await until(kept);
    expect(kept().turns).toHaveLength(1);
    // The list too, a moment after it changed.
    await until(() => phone.storage["phone.kept.Mac"]?.includes(session));

    await start({ away: true });
    open();
    await until(() => s()?.turns?.length === 1);
    see();
    expect(text()).toContain("quick overview");
    // Said on another device meanwhile.
    await machine.handle("session.send", { id: session, text: "Second" });
    phone.away = false;
    phone.tell("online");
    await until(() => s()?.turns?.length === 2);
    expect(phone.views.get("s").conn).toBe("open");
    // And kept anew.
    await until(() => kept().turns.length === 2);
}, 40_000);

test("its machine's Cavvy started again since: the conversation is as it is now, once each", async () => {
    // As kept by another reading of the session: nothing to catch up from.
    const was = kept();
    phone.kept.set(`Mac/${session}`, JSON.stringify({ ...was, epoch: "another", seq: 3, turns: was.turns.slice(0, 1) }));
    await start();
    open();
    await until(() => s()?.turns?.length === 2);
    expect(new Set(s().turns).size).toBe(2);
    await until(() => kept().turns.length === 2);
}, 20_000);

test("what it was asking or doing when it was kept isn't shown as if it were now", async () => {
    const was = kept();
    const turns = was.turns.map((t: any, i: number) => (i === was.turns.length - 1 ? { ...t, status: "running", endedAt: undefined } : t));
    phone.kept.set(`Mac/${session}`, JSON.stringify({ ...was, epoch: "another", turns, state: { ...was.state, busy: true, status: "running", interactions: [{ id: "x", kind: "question", questions: [{ question: "Which?", header: "Which", options: [{ label: "A" }, { label: "B" }] }] }] } }));
    await start({ away: true });
    open();
    await until(() => s()?.turns?.length === 2);
    see();
    expect(s().card).toBeUndefined();
    expect(text()).not.toContain('"k":"live"');
    phone.away = false;
    phone.tell("online");
    await until(() => s()?.conn === "open" && !s().busy);
}, 20_000);

test("one that can't be read is asked for as any other", async () => {
    phone.kept.set(`Mac/${session}`, "{");
    await start();
    open();
    await until(() => s()?.turns?.length === 2);
}, 20_000);

test("until its machine has answered, what's new in it is still new", async () => {
    await until(kept);
    await start({ away: true });
    const seen = () => JSON.parse(phone.storage["cavvy.seen"] ?? "{}")[session];
    const was = seen();
    open();
    await until(() => s()?.turns?.length === 2);
    await Bun.sleep(50);
    expect(seen()).toBe(was);
    phone.away = false;
    phone.tell("online");
    await until(() => seen() > was);
    phone.away = false;
}, 20_000);

test("deleted there while the phone wasn't listening, or the phone removed there: nothing stays on it", async () => {
    phone.kept.set("Mac/long-gone", "{}");
    await start();
    await until(() => !phone.kept.has("Mac/long-gone"));
    expect(phone.kept.has(`Mac/${session}`)).toBe(true);
    phone.away = phone.removed = true;
    phone.drop();
    await until(() => !phone.kept.size);
    // Let in again.
    phone.away = phone.removed = false;
    phone.storage["phone.machines"] = JSON.stringify([{ key: "Mac", name: "Mac", id: machine.id, platform: "darwin" }]);
    await start();
    open();
    await until(kept);
}, 20_000);

test("a machine removed, or a session deleted, leaves nothing on the phone", async () => {
    await until(kept);
    await phone.run("delete", { id: session });
    await until(() => !phone.kept.has(`Mac/${session}`));
    phone.kept.set("Mac/other", "{}");
    await phone.run("machine.remove", { key: "Mac" });
    await until(() => !phone.kept.size);
}, 20_000);
