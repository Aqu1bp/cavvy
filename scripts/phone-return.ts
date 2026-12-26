// Only run inside the isolated simulator check. Neither transcripts, links nor ids go into the log.
import { mkdtempSync, copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { driver } from "./phone-input";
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
let simDriver:ReturnType<typeof driver>, display={width:420,height:912};
const touch = async (x:number,y:number,what:string)=>{
    console.log("Touch",what,x.toFixed(2),y.toFixed(2));
    await simDriver.call({op:"touch",x,y,system:what==="open"||what==="local"});
};
const tap = async (f:number[],what:string) => touch(
    Math.min(.97,(f[0]+f[2]*(what==="input" ? .84 : .5))/display.width),
    (f[1]+f[3]*.5)/display.height, what);
const controls = async () => {
    const result = await simDriver.call({op:"describe"});
    if(result.width && result.height) display = result;
    return result.nodes as any[];
};
const handleSheet = async (text:string) => {
    if(text.includes("cavvy") && text.includes("open") && text.includes("cancel")) {
        const button=await simDriver.call({op:"button",label:"Open"});
        if(button.found===false) await touch(.677,.544,"open");
        else console.log("Opened the app link");
        await delay(1200);
        return true;
    }
    if(text.includes("localnetwork") && text.includes("allow")) {
        const allow=await simDriver.call({op:"button",label:"Allow"});
        if(allow.found!==false) {await delay(1200);return true}
    }
    if((text.includes("notification")||text.includes("liveactivities")) && (text.includes("allow")||text.includes("notnow"))){
        await simDriver.call({op:"button",label:text.includes("notnow")?"Not Now":"Allow"});
        await delay(1200);
        return true;
    }
    return false;
};
const open = async (url: string) => {
    device("openurl", url);
    await delay(1200);
    await handleSheet(screen());
};
const action = (name: string, p: object) => open("cavvy://act/" + name + "?p=" + encodeURIComponent(JSON.stringify(p)));
const launch = () => device("launch", bundle).trim();
const hide = () => device("launch", "com.apple.Preferences");
const screen = () => {
    device("io", "screenshot", output);
    return tool([join(process.env.RUNNER_TEMP!, "phone-read"), output]).toLowerCase().replace(/[^a-z0-9]/g, "");
};
async function see(...words: string[]) {
    const until = Date.now() + 65000;
    let text = "";
    while (Date.now() < until) {
        await delay(600);
        text = screen();
        if (await handleSheet(text)) continue;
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
    say("Connect the XCTest touch and keyboard driver");
    simDriver=driver(sim);
    await simDriver.ready();
    say("Seed 600 sessions including a forty-turn conversation");
    const longer = await history();
    const { port, proc } = await startDemoServer({ dir: scratch, token, dist: resolve("gui/dist"), timeoutMs: 120000 });
    stop = () => proc.kill();
    await line(port);
    const ws = new WebSocket("ws://127.0.0.1:" + port + "/ws", ["cavvy.v1", "auth." + token, "window." + crypto.randomUUID().replaceAll("-", "")]);
    let n = 0;
    await new Promise<void>((ok, no) => { ws.onopen = () => ok(); ws.onerror = () => no(new Error("socket")); });
    const call = (method: string, params: object = {}) => new Promise<any>((ok, no) => {
        const id = ++n;
        const timer = setTimeout(() => no(new Error("timeout")), 115000);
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
    await action("pair", { url });
    for (let i = 0; i < 80; i++) {
        await delay(500);
        if ((await call("phones.state")).phones.length) { console.log("Phone paired"); break; }
        if(i===4 || i===24) await handleSheet(screen());
    }
    await see("airport","boardingchecklist");
    const all=await call("sessions.lists",{limit:300});
    if(all.sessions.length!==300 || all.archived.length!==300) throw new Error("fixture");
    console.log("The demo has 300 current and 300 archived chats");
    say("Read the first reply");
    const chat = () => open("cavvy://session/" + id);
    await chat();
    await see("overview");
    say("Set the unsent draft");
    await action("fill", { id, text: "Keep my draft" });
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
    await action("submit",{ id, text:message, ask:"" });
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
    await action("fill",{id,text:"Keep my draft"});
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
    await chat();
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
    {
        const input = (n:any) => /textfield|textarea|textview/i.test(n.role||"") && (String(n.value||"").includes("Keep my draft")||n.placeholder==="Reply");
        const fields = await controls();
        const field = fields.find(input) ?? fields.find(n=>/textfield|textarea|textview/i.test(n.role||""));
        console.log("Text areas",fields.filter(n=>/textfield|textarea|textview/i.test(n.role||"")).length);
        if (!field) throw new Error("input");
        await tap(field.frame, "input");
        await delay(1500);
        await delay(19000);
        const before = await line("window");
        if (!before.blocked) throw new Error("drop");
        const continued = "Keep my draft for later";
        await simDriver.call({op:"type"});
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
    }
    say("Open a long saved chat with a large previous reply");
    await open("cavvy://home");
    await see("airport","boardingchecklist");
    const boarding=(await controls()).find(n=>String(n.label).includes("Boarding checklist") && n.frame?.[2]>10);
    const stuck = await line("window");
    console.log("Before switching chats",stuck);
    if(stuck.blocked!==1) throw new Error("drop");
    if(boarding) await tap(boarding.frame,"long chat");
    else await open("cavvy://session/"+longer);
    await see("flightisontime","showearlier");
    const moved = await line("count");
    console.log("After switching chats",moved);
    if(moved.accepted!==stuck.accepted+1) throw new Error("drop");
    say("Request earlier messages from the iPhone");
    const earlier=(await controls()).find(n=>n.label==="Show earlier" && n.role==="AXButton");
    if(!earlier) throw new Error("input");
    await tap(earlier.frame,"show earlier");
    await delay(4000);
    for(let i=0; i<4 && !screen().includes("boardingpass");i++){
        await simDriver.call({op:"swipe"});
        await delay(1400);
    }
    await see("boardingpass");
    console.log("The earlier answer is on screen");
    say("Open the archive and read an archived title");
    await open("cavvy://home");
    await see("airport","boardingchecklist");
    await open("cavvy://go/archived");
    await see("archived","projectnotes");
    say("Start a chat in the recent folder");
    await open("cavvy://home");
    await see("airport","boardingchecklist");
    const adding = await simDriver.call({op:"button",label:"New session"});
    if (adding.found===false) await open("cavvy://go/new");
    await see("acmeplatform","mockopus");
    await action("fill",{text:"Find the departure time"});
    await see("findthedeparture","acmeplatform");
    const newSend = (await controls()).find(n=>n.label==="Send" && n.role==="AXButton");
    if(!newSend) throw new Error("input");
    await tap(newSend.frame,"send in recent folder");
    await see("findthedeparture","overview");
    const beforeNew = new Set(all.sessions.map((s:any)=>s.id));
    const fresh = (await call("sessions.list", {})).filter((s:any)=>!beforeNew.has(s.id));
    if (fresh.length!==1 || fresh[0].projectName!=="acme-platform" || fresh[0].cwd!==all.sessions.find((s:any)=>s.id===id).cwd) throw new Error("duplicate");
    const newTurns = (await call("session.open",{id:fresh[0].id})).turns;
    if (newTurns.length!==1 || newTurns[0].prompt.text!=="Find the departure time") throw new Error("duplicate");
    say("A single reply appeared in the chosen project");
    say("Passed the iPhone connection checks on the shaped link");
    ws.close();
} catch (e) {
    const message = e instanceof Error && ["rpc","socket","screen","timeout","operation","mock","relaunch","drop","duplicate","input","early"].includes(e.message) ? e.message : "failure";
    console.error("Failed at",stage,message);
    try { device("io", "screenshot", output); copy(); } catch {}
    process.exitCode = 1;
} finally { stop?.(); wire.terminate(); await simDriver?.stop(); }
// All history is synthetic and lives under this run's temporary demo home.
async function history() {
    const home = join(scratch,"home"), dir = join(scratch,"acme-platform");
    mkdirSync(home,{ recursive:true });
    mkdirSync(dir,{ recursive:true });
    process.env.CAVVY_HOME = home;
    const { Session } = await import("../src/agent/session");
    const archived:string[] = [];
    for (let i=0;i<598;i++) {
        const s=Session.create(dir);
        s.push({role:"user", content:[{type:"text",text:"Review the work in the example project"}]});
        s.setTitle("Project notes " + (i+1));
        if(i<300) archived.push(s.meta.id);
        s.release();
    }
    const chat=Session.create(dir);
    for(let i=0;i<40;i++){
        const text=i===39?"The flight is on time.": i===38?"Review the boarding pass. ".repeat(760)+"The gate has changed.": "Checked the route.";
        chat.push({role:"user", content:[{type:"text",text:i===39?"Check the flight":"Review stop "+(i+1)}]});
        chat.push({role:"assistant",content:[{type:"text",text}],provider:"mock",model:"mock-opus",stopReason:"end_turn"});
    }
    chat.setTitle("Boarding checklist");
    const key=chat.meta.id;
    chat.release();
    await Bun.write(join(home,"gui.json"),JSON.stringify({ archived }));
    return key;
}
