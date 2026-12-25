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
    expect(performance.now() - at).toBeLessThan(1000);
}, 20_000);
