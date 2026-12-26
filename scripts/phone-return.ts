// Only run inside the isolated simulator check. Neither transcripts, links nor ids go into the log.
import { mkdtempSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { startDemoServer } from "./demo-server";
const scratch = mkdtempSync(join(process.env.RUNNER_TEMP!, "ios-demo-"));
const sim = process.env.SIM!;
const bundle = "dev.cavvy.prototype";
const output = join(scratch, "screen.png");
const delay = Bun.sleep;
const results = join(process.env.RUNNER_TEMP!, "screens");
mkdirSync(results);
let index = 0;
const copy = () => copyFileSync(output, join(results, "demo-" + (++index) + ".png"));
const token = crypto.randomUUID().replaceAll("-", "");
let stage = "demo startup";
const say = (s: string) => console.log(stage = s);
const tool = (cmd: string[]) => {
    const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
    if (p.exitCode) throw new Error("operation");
    return p.stdout.toString();
};
const device = (op: string, ...args: string[]) => tool(["xcrun", "simctl", op, sim, ...args]);
const open = (url: string) => device("openurl", url);
const action = (name: string, p: object) => open("cavvy://act/" + name + "?p=" + encodeURIComponent(JSON.stringify(p)));
const launch = () => device("launch", bundle).trim();
const hide = () => device("launch", "com.apple.Preferences");
const screen = () => {
    device("io", "screenshot", output);
    return tool([join(process.env.RUNNER_TEMP!, "phone-read"), output]).toLowerCase().replace(/[^a-z0-9]/g, "");
};
async function see(...words: string[]) {
    const until = Date.now() + 32000;
    let text = "";
    while (Date.now() < until) {
        await delay(600);
        text = screen();
        if (words.every((w) => text.includes(w))) {
            console.log("Screen contains", ...words);
            copy();
            return text;
        }
    }
    const known = ["scan", "home", "code", "cavvy", "message", "acme", "untitled", "connect", "session", "plan", "background", "waiting", "overview", "later", "return", "settings", "allow", "permission", "retry", "update", "invalid", "problem", "earlier", "offline", "ready", "notifications", "failed", "new", "error", "notnow", "continue", "paste", "ok", "keyboard", "unreachable", "safari", "photos", "network", "local", "draft", "welcome", "simulator"];
    console.log("Screen length", text.length, "recognized", known.filter((w)=>text.includes(w)).join(" "));
    copy();
    throw new Error("screen");
}
let stop: (() => void) | undefined;
try {
    const { port, proc } = await startDemoServer({ dir: scratch, token, dist: resolve("gui/dist"), timeoutMs: 120000 });
    stop = () => proc.kill();
    const ws = new WebSocket("ws://127.0.0.1:" + port + "/ws", ["cavvy.v1", "auth." + token, "window." + crypto.randomUUID().replaceAll("-", "")]);
    let n = 0;
    await new Promise<void>((ok, no) => { ws.onopen = () => ok(); ws.onerror = () => no(new Error("socket")); });
    const call = (method: string, params: object = {}) => new Promise<any>((ok, no) => {
        const id = ++n;
        const timer = setTimeout(() => no(new Error("timeout")), 45000);
        ws.onmessage = ({ data }) => {
            const v = JSON.parse(String(data));
            if (v.id !== id) return;
            clearTimeout(timer);
            if (v.error) return no(new Error("rpc"));
            ok(v.result);
        };
        ws.send(JSON.stringify({ id, method, params }));
    });
    const cwd = join(scratch, "acme-platform");
    say("Trust the demo project");
    await call("projects.trust", { path: cwd, trust: true });
    say("Open a conversation with the mock model");
    const id = (await call("session.create", { cwd })).state.id;
    const send = async (text: string) => {
        await call("session.send", { id, text });
        for (let i = 0; i < 100; i++) {
            await delay(200);
            if ((await call("sessions.list", {})).some((s: any) => s.id === id && s.status === "idle")) return;
        }
        throw new Error("mock");
    };
    await send("Hello from the airport");
    await call("session.rename", { id, title: "Airport demo" });
    say("Check the fresh install");
    const pid = launch();
    await see("scanthecode");
    say("Pair the simulator with the throwaway demo");
    const url = (await call("phones.showCode")).code.url;
    console.log("Has a relay", !!new URL(url).searchParams.get("r"));
    action("pair", { url });
    for (let i = 0; i < 80; i++) {
        await delay(500);
        if ((await call("phones.state")).phones.length) { console.log("Phone paired"); break; }
    }
    await see("airport");
    say("Read the first reply");
    const chat = () => open("cavvy://session/" + id);
    chat();
    await see("overview");
    say("Set the unsent draft");
    action("typed", { id, text: "Keep my draft" });
    await see("keepmydraft");
    say("Return from a short app switch");
    hide();
    await delay(3500);
    if (launch() !== pid) throw new Error("relaunch");
    await see("overview", "keepmydraft");
    say("Background the app, close both server sockets and send a new turn");
    hide();
    await delay(35000);
    writeFileSync(join(scratch,"drop"),"");
    await delay(1100);
    const dropped = Number(await Bun.file(join(scratch, "dropped")).text());
    console.log("Phone sockets dropped", dropped);
    if (!(dropped >= 2)) throw new Error("drop");
    await send("Back from airplane mode");
    if (launch() !== pid) throw new Error("relaunch");
    const text = await see("airplanemode", "keepmydraft", "overview");
    if (text.split("airplanemode").length !== 2) throw new Error("duplicate");
    say("Cold relaunch and another reply");
    hide();
    await delay(3000);
    device("terminate",bundle);
    await send("Open after landing");
    launch();
    await see("airport");
    chat();
    await see("afterlanding", "overview", "keepmydraft");
    say("Passed iPhone simulator return and relaunch");
    ws.close();
} catch (e) {
    const message = e instanceof Error && ["rpc","socket","screen","timeout","operation","mock","relaunch","drop","duplicate"].includes(e.message) ? e.message : "failure";
    console.error("Failed at",stage,message);
    process.exitCode = 1;
} finally { stop?.(); }
