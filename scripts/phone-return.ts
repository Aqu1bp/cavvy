// Only run inside the isolated simulator check. Neither transcripts, links nor ids go into the log.
import { mkdtempSync, copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { SimHelper } from "../src/simulator/helper";
import { strokesForText, strokesForPress } from "../src/simulator/keys";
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
const wire = new Worker(new URL("./phone-lines.ts",import.meta.url).href);
const line = (x?:string|number) => new Promise<any>((ok,no) => {
    const timeout=setTimeout(()=>no(new Error("timeout")),5000);
    wire.onmessage = e => {clearTimeout(timeout); ok(e.data)};
    if (x !== undefined) wire.postMessage(x);
});
let stop: (() => void) | undefined;
try {
    process.env.CAVVY_SIMULATOR_PROXY = String(await line());
    const { port, proc } = await startDemoServer({ dir: scratch, token, dist: resolve("gui/dist"), timeoutMs: 120000 });
    stop = () => proc.kill();
    await line(port);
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
    action("fill", { id, text: "Keep my draft" });
    await see("keepmydraft");
    console.log("Initial connections", await line("count"));
    say("Return from a short app switch");
    hide();
    await delay(3500);
    if (launch() !== pid) throw new Error("relaunch");
    await see("overview", "keepmydraft");
    console.log("After a short app switch", await line("count"));
    say("Leave the phone idle with a silent chat while the list still works");
    await delay(19000);
    const quiet = await line("window");
    console.log("Before idle send",quiet);
    if (quiet.blocked !== 1) throw new Error("drop");
    const message = "Hello from the plane";
    action("submit",{ id, text:message, ask:"" });
    const waitSent = async (expected = message) => {
        const until = performance.now() + 35000;
        while (performance.now() < until) {
            await delay(500);
            const turns = (await call("session.open",{id})).turns.filter((t:any)=>t.prompt?.text===expected);
            if (turns.length > 1) throw new Error("duplicate");
            if (turns.length===1 && turns[0].status === "done") return;
        }
        throw new Error("timeout");
    };
    await waitSent();
    await see("fromtheplane","overview");
    const active = await line("count");
    console.log("After idle send",active);
    if (active.accepted <= quiet.accepted) throw new Error("drop");
    action("fill",{id,text:"Keep my draft"});
    await see("keepmydraft");
    say("Leave the chat open and read a reply from another window after the chat stops receiving");
    await delay(19000);
    const reading = await line("window");
    console.log("Before passive read",reading);
    if (!reading.blocked) throw new Error("drop");
    await send("Hello from the other window");
    const read = await see("otherwindow", "overview", "keepmydraft");
    if (read.split("otherwindow").length !== 2) throw new Error("duplicate");
    const caughtUp = await line("count");
    console.log("After passive read",caughtUp);
    if (caughtUp.accepted !== reading.accepted + 1) throw new Error("drop");
    say("Background the app and silently stop both phone streams");
    hide();
    await delay(3500);
    const gone = await line("silent");
    console.log("Stalled streams",gone);
    if (gone.blocked < 2) throw new Error("drop");
    await send("Greetings from the crew");
    if (launch() !== pid) throw new Error("relaunch");
    const seen = await see("fromthecrew", "overview", "keepmydraft");
    if (seen.split("fromthecrew").length !== 2) throw new Error("duplicate");
    const back = await line("count");
    console.log("After two silent streams",back);
    if (back.accepted < gone.accepted+2) throw new Error("drop");
    say("Background the app for 35 seconds, disconnect both streams and send a new turn");
    hide();
    await delay(35000);
    const dropped = await line("drop");
    console.log("Phone sockets dropped",dropped.sockets);
    await send("Back from airplane mode");
    if (launch() !== pid) throw new Error("relaunch");
    const text = await see("airplanemode", "keepmydraft", "overview");
    if (text.split("airplanemode").length !== 2) throw new Error("duplicate");
    say("Stop the app, block the connection and launch again offline");
    hide();
    await delay(3000);
    device("terminate",bundle);
    await line("halt");
    await send("Open after landing");
    launch();
    await see("airport");
    chat();
    const offline = await see("airplanemode","overview","keepmydraft");
    if (offline.includes("afterlanding")) throw new Error("drop");
    const blocked = await line("count");
    console.log("While offline",blocked);
    if (!blocked.rejected) throw new Error("drop");
    say("Restore the connection and check for the missed reply");
    await line("resume");
    const restored = await see("afterlanding", "overview", "keepmydraft");
    if (restored.split("afterlanding").length !== 2) throw new Error("duplicate");
    await waitSent();
    console.log("Phone send was accepted exactly once");
    say("Use the iPhone keyboard to continue the draft after a stall");
    const developer = tool(["xcode-select","-p"]).trim();
    const simDriver = SimHelper.start(join(process.env.RUNNER_TEMP!, "cavvy-sim"), developer, sim, {});
    try {
        const display = await Promise.race([simDriver.ready,delay(30000).then(()=>{throw new Error("timeout")})]);
        console.log("Input connected",display.width,display.height);
        const tap = async (f: number[], what:string) => {
            const x = Math.min(.97,(f[0]+f[2]*(what==="input" ? .84 : .5))*display.scale/display.width);
            const y = (f[1]+f[3]*.5)*display.scale/display.height;
            console.log("Touch",what,x.toFixed(2),y.toFixed(2));
            await simDriver.call({op:"touch",phase:"down",x,y});
            await delay(100);
            await simDriver.call({op:"touch",phase:"up",x,y});
        };
        const controls = async () => {
            const nodes:any[]=[];
            const walk=(n:any)=>{if(n?.frame)nodes.push(n);(n?.children??[]).forEach(walk)};
            walk((await simDriver.call({op:"describe"})).tree);
            return nodes;
        };
        const input = (n:any) => /textfield|textarea|textview/i.test(n.role||"") && (String(n.value||"").includes("Keep my draft")||n.placeholder==="Reply");
        const field = (await controls()).find(input);
        if (!field) throw new Error("input");
        await tap(field.frame, "input");
        await delay(1500);
        await simDriver.call({op:"keys",keys:strokesForPress("ArrowRight",["cmd"])});
        await delay(19000);
        const before = await line("window");
        if (!before.blocked) throw new Error("drop");
        const continued = "Keep my draft for later";
        await simDriver.call({op:"keys",keys:strokesForText(" for later"),gapMs:210});
        await see("keepmydraftforlater");
        const until = performance.now() + 10000;
        let after = await line("count");
        while (after.accepted === before.accepted && performance.now() < until) {
            await delay(100);
            after = await line("count");
        }
        console.log("Replacements before Send",after.accepted-before.accepted);
        if (after.accepted !== before.accepted+1) throw new Error("drop");
        if ((await call("session.open",{id})).turns.some((t:any)=>t.prompt?.text===continued)) throw new Error("early");
        say("Press Send on the iPhone and read the reply");
        const submit = (await controls()).find(n=>n.label==="Send" && n.role==="AXButton");
        if (!submit) throw new Error("input");
        await tap(submit.frame, "send");
        await waitSent(continued);
        const delivered = await see("keepmydraftforlater","overview");
        if(delivered.split("keepmydraftforlater").length!==2) throw new Error("duplicate");
        console.log("Typed draft stayed local until Send and the turn finished exactly once");
    } finally { simDriver.stop() }
    say("Passed the iPhone connection checks on the shaped link");
    ws.close();
} catch (e) {
    const message = e instanceof Error && ["rpc","socket","screen","timeout","operation","mock","relaunch","drop","duplicate","input","early"].includes(e.message) ? e.message : "failure";
    console.error("Failed at",stage,message);
    try { device("io", "screenshot", output); copy(); } catch {}
    process.exitCode = 1;
} finally { stop?.(); wire.terminate(); }
