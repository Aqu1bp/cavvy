// The bundled phone core against an isolated Cavvy and mock model, over a shared, shaped link.
//   bun --no-env-file scripts/mobile-link-bench.ts [--rtt 300] [--kbps 400] [--runs 3]
//   bun --no-env-file scripts/mobile-link-bench.ts --large --kbps 64 --runs 1
//   bun --no-env-file scripts/mobile-link-bench.ts --upload --kbps 64 --runs 1
//   bun --no-env-file scripts/mobile-link-bench.ts --history --kbps 128
//   bun --no-env-file scripts/mobile-link-bench.ts --conversation --kbps 128
//   bun --no-env-file scripts/mobile-link-bench.ts --idle --kbps 128 --runs 1
//   bun --no-env-file scripts/mobile-link-bench.ts --idle --draft --kbps 128 --runs 1
// Use --core <previous core.js> to compare on the same server. Measures the views sent to Swift,
// including the latest reply rows. Excludes native setup, the iroh dial and drawing on the device.
import { randomBytes } from "node:crypto";
import { connect, createServer, type Socket } from "node:net";
import { parseArgs } from "node:util";
import { startMachine, startPhone, until } from "../test/helpers/phone-core";

const { values } = parseArgs({ options: {
    rtt: { type: "string", default: "300" }, kbps: { type: "string", default: "400" },
    runs: { type: "string", default: "3" }, core: { type: "string" }, large: { type: "boolean" }, history: { type: "boolean" },
    conversation: { type: "boolean" }, idle: { type: "boolean" }, draft: { type: "boolean" }, upload: { type: "boolean" },
} });
const rtt = Number(values.rtt), kbps = Number(values.kbps), runs = Number(values.runs);
if (!(Number.isFinite(rtt) && rtt >= 0 && Number.isFinite(kbps) && kbps > 0 && Number.isInteger(runs) && runs > 0)) throw new Error("Check --rtt, --kbps and --runs.");

// FIFO in each direction, shared between the list and the window. Deliver a large reply in
// pieces so the phone can see bytes arriving long before it sees the complete message.
async function shape(port: number) {
    let total = 0, listBytes = 0, opened = 0, sent = 0, deliveries = 0;
    const lists = new WeakSet<Socket>();
    const silent = new WeakSet<Socket>();
    const sockets = new Set<Socket>();
    const pipe = (down: boolean) => {
        let free = 0;
        const queue: { to: Socket; part: Buffer; at: number }[] = [];
        function deliver() {
            while (queue.length && queue[0]!.at <= performance.now()) {
                const { to, part } = queue.shift()!;
                if (to.destroyed) continue;
                if (down) total += part.length;
                else { sent += part.length; deliveries++; }
                if (down && lists.has(to)) listBytes += part.length;
                to.write(part);
            }
            if (queue.length) setTimeout(deliver, Math.ceil(queue[0]!.at - performance.now())).unref();
        }
        return (to: Socket, data: Buffer) => {
            const start = !queue.length;
            for (let i = 0; i < data.length; i += 1200) {
                const part = Buffer.from(data.subarray(i, i + 1200)), now = performance.now();
                free = Math.max(free, now) + part.length * 8 / kbps;
                queue.push({ at: free + rtt / 2, to, part });
            }
            if (start) deliver();
        };
    };
    const up = pipe(false), down = pipe(true);
    const server = createServer((local) => {
        const remote = connect(port, "127.0.0.1");
        opened++;
        sockets.add(local);
        local.once("data", (d) => { if (d.toString("ascii", 0, 14) === "GET /ws?first=") lists.add(local); });
        const end = () => { sockets.delete(local); local.destroy(); remote.destroy(); };
        local.setNoDelay().on("data", (d) => { if (!silent.has(local)) up(remote, d); }).on("close", end).on("error", end);
        remote.setNoDelay().on("data", (d) => { if (!silent.has(local)) down(local, d); }).on("close", end).on("error", end);
    });
    await new Promise<void>((resolve, reject) => server.on("error", reject).listen(0, "127.0.0.1", resolve));
    const at = server.address();
    if (!at || typeof at === "string") throw new Error("No port");
    const drop = () => { for (const s of sockets) s.destroy(); };
    const stallChat = () => {
        const chat = [...sockets].filter((s) => !lists.has(s));
        if (chat.length !== 1 || sockets.size !== 2) throw new Error("Expected an open list and chat");
        silent.add(chat[0]!);
    };
    // Delivery at the far end stands in for a transport acknowledgement.
    const traffic = () => ({ list: listBytes, window: total - listBytes, sent, heard: total + deliveries });
    return { port: at.port, received: () => total, traffic, opened: () => opened, drop, stallChat, close: () => { drop(); server.close(); } };
}

if ([values.history, values.conversation, values.large, values.idle, values.upload].filter(Boolean).length > 1) throw new Error("Choose one of --history, --conversation, --large, --upload and --idle.");
if (values.draft && !values.idle) throw new Error("Use --draft with --idle.");
const count = values.conversation ? runs : Math.max(24, runs);
if (values.history && count > 24) throw new Error("--history takes at most 24 runs.");
// Code from the checkout makes the turns compress like different replies, not one repeated string.
const code = values.conversation ? await Bun.file(new URL("../src/server/runtime.ts", import.meta.url)).text() : "";
const replies = Array.from({ length: 40 }, (_, i) => `A quick overview of section ${i}\n${code.slice(i * 2560, (i + 1) * 2560)}`);
const history = values.history ? { older: 300 - count, archived: 300 }
    : values.conversation ? { older: runs, archived: 0, conversations: Array.from({ length: runs }, () => replies) } : undefined;
const machine = await startMachine(history, { keepOpen: true });
const wait = <T>(f: () => T) => until(f, 60_000);
const settle = () => Bun.sleep(rtt + 500);
const samples: Record<string, number>[] = [];
try {
    if (values.core) machine.script = await Bun.file(values.core).text();
    const ids = values.conversation ? machine.older : [machine.session];
    while (ids.length < count) {
        const id = (await machine.handle("session.create", { cwd: machine.cwd })).state.id;
        ids.push(id);
        await machine.handle("session.send", { id, text: `Test prompt for chat ${ids.length}` });
    }
    if (values.history && new Set([...ids, ...machine.older, ...machine.archived]).size !== 600) throw new Error("Expected 600 different demo sessions");
    if (values.large) for (const id of ids.slice(0, runs)) await machine.handle("session.send", { id, text: randomBytes(64_000).toString("base64") });
    for (let i = 0; i < 500; i++) {
        const list = await machine.handle("sessions.list", { limit: ids.length });
        if (list.length === ids.length && list.every((s: { status: string }) => s.status === "idle")) break;
        if (i === 499) throw new Error("Fixture didn't settle");
        await Bun.sleep(20);
    }

    for (const id of ids.slice(0, runs)) {
        const link = await shape(machine.port);
        let start = performance.now();
        const elapsed = () => Math.round(performance.now() - start);
        let phone = startPhone({ ...machine, port: link.port });
        phone.received = link.traffic;
        const open = (key: string, name: string, params: object) => phone.tell("open", key, name, JSON.stringify(params));
        const chat = () => phone.views.get("session");
        const up = () => phone.views.get("list")?.machines[0]?.up;
        const lastReply = async (except?: string) => {
            const turn = await wait(() => {
                const t = chat()?.turns?.at(-1);
                return t && t !== except && !t.startsWith("sending-") && !chat().busy && t;
            });
            open(turn, "turn", { session: id, turn });
            await wait(() => JSON.stringify(phone.views.get(turn)?.rows)?.includes("quick overview"));
            return turn;
        };
        const row: Record<string, number> = {};
        try {
            for (const name of ["toasts", "at", "sheets", "outside"]) open(name, name, {});
            await wait(() => up() && phone.views.get("list").rows.some((r: any) => r.id === id));
            row.listMs = elapsed();
            row.listBytes = link.received();
            const full = values.history && wait(() => phone.views.get("list")?.rows.length === 300 && phone.views.get("list")?.archived === 300);
            start = performance.now();
            const complete = full && full.then(() => { row.fullMs = row.listMs! + elapsed(); });
            for (const name of ["session", "box", "inside", "panels"]) open(name, name, { id });
            void phone.run("activate", { id });
            if (values.large) {
                const from = link.received();
                await wait(() => link.received() - from > 5000);
                phone.tell("shown", false);
                await Bun.sleep(200);
                phone.tell("shown", true);
            }
            let turn = await lastReply();
            row.tapMs = elapsed();
            if (complete) await complete;
            await settle();
            row.listAndTapBytes = link.received();
            row.sockets = link.opened();
            if (values.idle || values.upload) {
                const text = values.upload ? "Review " + randomBytes(64_000).toString("base64") : "Hello from the plane", draft = "Hello";
                if (values.draft) {
                    await phone.run("typed", { id, text: draft, ask: "" });
                    await settle();
                }
                // No FIN or close event. The list still works, but the first send
                // on the idle chat gets no answer until the phone replaces its socket.
                if (values.idle) {
                    await Bun.sleep(17_000);
                    link.stallChat();
                }
                if (values.draft) {
                    for (let i = draft.length + 1; i <= text.length; i++) {
                        await phone.run("typed", { id, text: text.slice(0, i), ask: "" });
                        await Bun.sleep(200);
                    }
                    if (phone.views.get("box")?.text !== text) throw new Error("Missing draft");
                    const current = await machine.handle("session.open", { id });
                    if (current.turns.at(-1)?.id !== turn) throw new Error("Unexpected turn before Send");
                }
                start = performance.now();
                const send = phone.run("submit", { id, text, ask: "" });
                if (values.upload) {
                    await Bun.sleep(600);
                    phone.tell("shown", false);
                    await Bun.sleep(300);
                    phone.tell("shown", true);
                }
                await lastReply(turn);
                row[values.upload ? "uploadReplyMs" : "idleReplyMs"] = elapsed();
                await send;
                await settle();
                if (values.upload && link.opened() !== row.sockets) throw new Error("Reconnected during upload");
                const result = await machine.handle("session.open", { id });
                const matches = result.turns.filter((t: { prompt?: { text: string } }) => t.prompt?.text === text);
                if (matches.length !== 1 || matches[0].status !== "done") throw new Error("Expected exactly one completed turn");
            } else if (values.conversation) {
                row.firstTurns = chat().turns.length;
                // The same gesture on both versions. Allow 1.2 seconds to scroll
                // up to the Show earlier button, then time the button itself.
                await phone.run("readingUp", { id, on: true });
                await Bun.sleep(1200);
                start = performance.now();
                await phone.run("earlier", { id });
                await wait(() => chat().turns.length === replies.length);
                row.showEarlierMs = elapsed();
                row.allBytes = link.received();
            } else if (!values.large) {
                phone.tell("shown", false);
                await settle();
                const before = link.received();
                phone.tell("shown", true);
                await settle();
                row.wakeBytes = link.received() - before;
                for (const phase of ["drop", "background"]) {
                    const hidden = phase === "background";
                    if (hidden) phone.tell("shown", false);
                    start = performance.now();
                    phone.away = hidden;
                    link.drop();
                    await wait(() => !up() && chat()?.conn !== "open");
                    await machine.handle("session.send", { id, text: hidden ? "While the app slept" : "What did I miss?" });
                    if (hidden) {
                        await Bun.sleep(3500);
                        start = performance.now();
                        phone.away = false;
                        phone.tell("shown", true);
                    }
                    await Promise.all([
                        wait(up).then(() => { row[`${phase}ListMs`] = elapsed(); }),
                        lastReply(turn).then((newest) => { turn = newest; row[`${phase}ReplyMs`] = elapsed(); }),
                    ]);
                    await settle();
                }
                if (values.history) {
                    // Let iOS put the app away entirely. Start a new core with just what
                    // made it to disk, and a reply it hasn't seen yet on the machine.
                    phone.tell("shown", false);
                    const { storage, kept } = phone;
                    await wait(() => kept.get(`Mac/${id}`)?.includes(turn) && storage["phone.kept.Mac"]);
                    phone.end();
                    link.drop();
                    await machine.handle("session.send", { id, text: "While the app was closed" });
                    const before = link.received();
                    start = performance.now();
                    phone = startPhone({ ...machine, port: link.port }, { storage, kept });
                    phone.received = link.traffic;
                    await wait(() => phone.views.get("list")?.rows?.some((r: any) => r.id === id));
                    row.savedListMs = elapsed();
                    await Bun.sleep(70);
                    open("session", "session", { id });
                    void phone.run("activate", { id });
                    await wait(() => chat()?.turns?.length);
                    row.savedChatMs = elapsed();
                    await Promise.all([
                        wait(() => up() && phone.views.get("list").archived === 300).then(() => { row.relaunchListMs = elapsed(); }),
                        lastReply(turn).then(() => { row.relaunchReplyMs = elapsed(); }),
                    ]);
                    row.relaunchBytes = link.received() - before;
                }
            }
            samples.push(row);
            console.log(JSON.stringify(row));
        } finally {
            phone.end();
            link.close();
        }
    }
    if (samples.length > 1) {
        const median = (key: string) => samples.map((s) => s[key]!).sort((a, b) => a - b)[Math.floor(samples.length / 2)];
        console.log("Median", JSON.stringify(Object.fromEntries(Object.keys(samples[0]!).map((key) => [key, median(key)]))));
    }
} finally {
    await machine.stop();
}
