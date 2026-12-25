// The phone's own line gone: said as that, not as its machine's doing, and tried again the moment there's one.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

let machine: Awaited<ReturnType<typeof startMachine>>;
let phone: ReturnType<typeof startPhone>;
beforeAll(async () => {
    machine = await startMachine();
    phone = startPhone(machine);
    phone.tell("open", "s", "session", JSON.stringify({ id: machine.session }));
    await until(() => phone.views.get("list")?.rows?.some((r: any) => r.id === machine.session));
}, 60_000);
afterAll(() => (phone?.end(), machine?.stop()));
const s = () => phone.views.get("s");
const mac = () => phone.views.get("list").machines[0];

test("one that has gone quiet is said to be waited for, and nothing once it's heard again", async () => {
    void phone.run("activate", { id: machine.session });
    await until(() => s()?.turns?.length && s().conn === "open");
    phone.tell("line", [machine.id], false);
    expect(s().problem).toBe("Waiting for connection");
    expect(mac()).toMatchObject({ up: false, cut: true, note: "No connection" });
    phone.tell("line", [], false);
    expect(s().problem).toBeUndefined();
    expect(mac().up).toBe(true);
    // One that is heard, over the same network say, isn't cut off by there being nothing else.
    phone.tell("line", [], true);
    expect(s().problem).toBeUndefined();
    phone.tell("line", [], false);
});

test("what's open beside the conversation says so as well, over what it last showed", async () => {
    await until(() => s()?.conn === "open" && !s().problem);
    for (const name of ["browser", "simulator"]) phone.tell("open", name, name, JSON.stringify({ id: machine.session }));
    const said = () => ["browser", "simulator"].map((n) => phone.views.get(n)?.away);
    await until(() => phone.views.get("browser")?.ready && phone.views.get("simulator")?.ready);
    expect(said()).toEqual([undefined, undefined]);
    phone.tell("line", [machine.id], false);
    expect(said()).toEqual(["Waiting for connection", "Waiting for connection"]);
    phone.tell("line", [], false);
    expect(said()).toEqual([undefined, undefined]);
    for (const name of ["browser", "simulator"]) phone.tell("close", name);
});

test("off the screen nothing's said of the line: the Lock Screen's answer needs its machine", async () => {
    phone.tell("line", [machine.id], false);
    expect(mac().up).toBe(false);
    phone.tell("shown", false);
    expect(mac().up).toBe(true);
    expect(mac().cut).toBeUndefined();
    // Said late, by a look that was under way.
    phone.tell("line", [machine.id], false);
    expect(mac().up).toBe(true);
    phone.tell("line", [], false);
    phone.tell("shown", true);
    expect(mac().up).toBe(true);
});

test("one that stays silent doesn't keep another waiting", async () => {
    phone.away = true;
    phone.tell("line", [machine.id, "asleep"], true);
    phone.drop();
    await until(() => !mac().up);
    await Bun.sleep(3500);
    phone.away = false;
    const at = performance.now();
    phone.tell("line", ["asleep"], false);
    await until(() => s().conn === "open" && mac().up);
    expect(performance.now() - at).toBeLessThan(2500);
    phone.tell("line", [], false);
}, 20_000);

test("with no line at all its machine isn't blamed, and it's tried at once when there's one", async () => {
    phone.away = true;
    phone.tell("line", [machine.id], true);
    phone.drop();
    await until(() => !mac().up);
    expect(s().problem).toBe("Waiting for connection");
    // Waiting ever longer between tries by now.
    await Bun.sleep(3500);
    phone.away = false;
    const at = performance.now();
    phone.tell("line", [], false);
    await until(() => s().conn === "open" && !s().problem && mac().up);
    expect(performance.now() - at).toBeLessThan(2500);
}, 20_000);

test("an answer to a card with no connection says at once that it wasn't sent", async () => {
    phone.tell("line", [machine.id], true);
    const at = performance.now();
    expect(await phone.run("respond", { id: machine.session, it: "a-card", response: { kind: "permission", choice: "yes" } })).toBe(false);
    expect(performance.now() - at).toBeLessThan(1000);
    expect([...phone.sockets.values()].some((x) => [...x.asked.values()].includes("session.respond"))).toBe(false);
    phone.tell("line", [], false);
});
