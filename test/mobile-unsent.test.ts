// A message written with no connection on the phone: it waits where it can be seen, and is there once, or back in the box.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Turn } from "../src/server/protocol";
import { startMachine, startPhone, until } from "./helpers/phone-core";

let machine: Awaited<ReturnType<typeof startMachine>>;
let phone: ReturnType<typeof startPhone>;
beforeAll(async () => {
    machine = await startMachine();
    phone = startPhone(machine);
    phone.tell("open", "s", "session", JSON.stringify({ id: machine.session }));
    phone.tell("open", "box", "box", JSON.stringify({ id: machine.session }));
    await until(() => phone.views.get("list")?.rows?.some((r: any) => r.id === machine.session));
    void phone.run("activate", { id: machine.session });
    await until(() => s()?.turns?.length && !s().busy);
}, 60_000);
afterAll(() => (phone?.end(), machine?.stop()));
const s = () => phone.views.get("s");
const box = () => phone.views.get("box");
const say = (text: string) => phone.run("submit", { id: machine.session, text });
const prompts = async () => ((await machine.handle("session.open", { id: machine.session })) as { turns: Turn[] }).turns.map((t) => t.prompt?.text);
/** Its machine has it: not only shown as sent. */
const there = (turns: number) => !s().unsent && s().turns.length === turns && !s().turns.at(-1).startsWith("sending-") && !s().busy;
const cut = async () => {
    phone.away = true;
    phone.tell("line", [machine.id], true);
    phone.drop();
    await until(() => s().conn !== "open");
};
const back = () => {
    phone.away = false;
    phone.tell("line", [], false);
};

test("it waits, can be taken back, and goes by itself once there's a connection", async () => {
    await cut();
    expect(await say("First")).toMatchObject({ how: "sent" });
    expect(s().unsent).toEqual({ text: "First" });
    expect(box().text).toBe("");
    await phone.run("unsend", { id: machine.session });
    expect(s().unsent).toBeUndefined();
    expect(box().text).toBe("First");
    await say("First, again");
    back();
    await until(() => there(2));
    expect(await prompts()).toEqual(["Hello", "First, again"]);
    expect(box().text).toBe("");
}, 20_000);

test("it goes too when its connection is there before the line is said to be", async () => {
    const n = s().turns.length;
    await cut();
    await say("Right behind it");
    phone.away = false;
    phone.tell("online");
    await until(() => s().conn === "open");
    await Bun.sleep(300);
    expect(s().unsent).toEqual({ text: "Right behind it" });
    phone.tell("line", [], false);
    await until(() => there(n + 1));
    expect((await prompts()).slice(n)).toEqual(["Right behind it"]);
}, 20_000);

test("the conversation went on meanwhile: it's back in the box, not sent", async () => {
    await cut();
    await say("Then do that");
    await machine.handle("session.send", { id: machine.session, text: "From the Mac" });
    back();
    await until(() => box().text === "Then do that");
    expect(s().unsent).toBeUndefined();
    expect((await prompts()).slice(-1)).toEqual(["From the Mac"]);
    await phone.run("typed", { id: machine.session, text: "" });
}, 20_000);

test("lost over its sending, it's there once, whether or not it had arrived", async () => {
    await until(() => !s().busy);
    const n = (await prompts()).length;
    // It gets there, and the answer doesn't come back.
    phone.deaf = true;
    const sent = say("Once only");
    await until(() => [...phone.sockets.values()].some((x) => [...x.asked.values()].includes("session.send")));
    await Bun.sleep(150);
    phone.drop();
    await sent;
    phone.deaf = false;
    phone.tell("online");
    await until(() => s().conn === "open" && !s().unsent && !s().busy);
    await Bun.sleep(300);
    expect((await prompts()).slice(n)).toEqual(["Once only"]);
    expect(box().text).toBe("");
}, 20_000);

test("the same mark twice is one message, and one that waited isn't taken once the conversation went on", async () => {
    const n = (await prompts()).length, last = async () => ((await machine.handle("session.open", { id: machine.session })) as { turns: Turn[]; epoch: string });
    const before = (await last()).turns.at(-1)!;
    const p = { id: machine.session, text: "Marked", once: "a-mark" };
    const [a, b] = await Promise.all([machine.handle("session.send", p), machine.handle("session.send", p)]);
    expect(a).toEqual(b);
    // Its place is long past by then, and it's still the one that came.
    await machine.handle("session.send", { ...p, after: { id: before.id, at: before.startedAt } });
    expect((await prompts()).slice(n)).toEqual(["Marked"]);
    const { epoch } = await last();
    const had = (once: string, epoch: string) => machine.handle("session.had", { id: machine.session, once, epoch });
    expect(await had("a-mark", "another")).toEqual({ had: true });
    expect(await had("no-mark", epoch)).toEqual({ had: false });
    expect(await had("no-mark", "another")).toEqual({});
    await expect(machine.handle("session.send", { ...p, once: "late", after: { id: before.id, at: before.startedAt } })).rejects.toMatchObject({ code: "moved" });
    expect((await prompts()).slice(n)).toEqual(["Marked"]);
    await until(() => !s().busy);
});

test("the app is ended while one waits: it waits on when it's started, and goes", async () => {
    await until(() => !s().busy);
    const n = (await prompts()).length;
    await until(() => phone.kept.get(`Mac/${machine.session}`)?.includes("Marked"));
    await cut();
    await say("After all that");
    const { storage, kept } = phone;
    phone.end();
    phone = startPhone(machine, { storage, kept, away: true });
    phone.tell("line", [], true);
    phone.tell("open", "s", "session", JSON.stringify({ id: machine.session }));
    phone.tell("open", "box", "box", JSON.stringify({ id: machine.session }));
    await until(() => phone.views.get("list")?.rows?.some((r: any) => r.id === machine.session));
    void phone.run("activate", { id: machine.session }).catch(() => undefined);
    await until(() => s()?.unsent);
    expect(s().unsent).toEqual({ text: "After all that" });
    // The next can't take its place.
    expect(await say("And this")).toMatchObject({ how: "kept" });
    back();
    phone.tell("online");
    await until(() => !s().unsent && !s().busy && s().conn === "open" && !s().turns.at(-1).startsWith("sending-"));
    expect((await prompts()).slice(n)).toEqual(["After all that"]);
}, 20_000);

test("nobody knows whether it came: it's in the box, and not sent again", async () => {
    await until(() => !s().busy);
    const n = (await prompts()).length, last = ((await machine.handle("session.open", { id: machine.session })) as { turns: Turn[] }).turns.at(-1)!;
    const { storage, kept } = phone;
    phone.end();
    storage[`phone.sent.${machine.session}`] = JSON.stringify({ text: "Who knows", once: "lost-mark", after: { id: last.id, at: last.startedAt }, at: Date.now(), maybe: { epoch: "another", times: 1 } });
    phone = startPhone(machine, { storage, kept });
    phone.tell("open", "s", "session", JSON.stringify({ id: machine.session }));
    phone.tell("open", "box", "box", JSON.stringify({ id: machine.session }));
    await until(() => phone.views.get("list")?.rows?.some((r: any) => r.id === machine.session));
    void phone.run("activate", { id: machine.session }).catch(() => undefined);
    await until(() => box()?.text.includes("Who knows"));
    expect(s().unsent).toBeUndefined();
    expect((await prompts()).slice(n)).toEqual([]);
    expect(storage[`phone.sent.${machine.session}`]).toBeUndefined();
}, 20_000);

test("written for one machine, it isn't sent to another that has the session", async () => {
    await until(() => !s().busy);
    const n = (await prompts()).length, last = ((await machine.handle("session.open", { id: machine.session })) as { turns: Turn[] }).turns.at(-1)!;
    const { storage, kept } = phone;
    phone.end();
    storage[`phone.sent.${machine.session}`] = JSON.stringify({ text: "For the other", once: "other-mark", after: { id: last.id, at: last.startedAt }, at: Date.now(), on: "Laptop" });
    phone = startPhone(machine, { storage, kept });
    phone.tell("open", "s", "session", JSON.stringify({ id: machine.session }));
    phone.tell("open", "box", "box", JSON.stringify({ id: machine.session }));
    await until(() => phone.views.get("list")?.rows?.some((r: any) => r.id === machine.session));
    void phone.run("activate", { id: machine.session }).catch(() => undefined);
    await until(() => box()?.text.includes("For the other"));
    expect((await prompts()).slice(n)).toEqual([]);
}, 20_000);
