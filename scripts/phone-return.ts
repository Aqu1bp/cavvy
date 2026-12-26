// Only run inside the isolated simulator check. Neither transcripts, links nor ids go into the log.
import { mkdtempSync, copyFileSync, mkdirSync, realpathSync } from "node:fs";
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
// Simulator launches and Vision can take longer than the input driver's HTTP
// timeout on a busy runner. Keep servicing the driver throughout.
const tool = async (cmd: string[]) => {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
    const [text, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    if (code) throw new Error("operation");
    return text;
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
    await device("openurl", url);
    await delay(1200);
    await handleSheet(await screen());
};
const action = (name: string, p: object) => open("cavvy://act/" + name + "?p=" + encodeURIComponent(JSON.stringify(p)));
const launch = async () => (await device("launch", bundle)).trim();
const hide = () => device("launch", "com.apple.Preferences");
const screen = async () => {
    await device("io", "screenshot", output);
    return (await tool([join(process.env.RUNNER_TEMP!, "phone-read"), output])).toLowerCase().replace(/[^a-z0-9]/g, "");
};
async function see(...words: string[]) {
    const until = Date.now() + 95000;
    let text = "";
    while (Date.now() < until) {
        await delay(600);
        text = await screen();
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
// Chat and list return independently. Check each upgrade once both have
// had time to answer, including on a server sending two full lists.
async function bothBack(before:any) {
    const from=performance.now();
    let after=await line("count");
    console.log("When chat is visible, new upgrades",after.chatUp-before.chatUp,after.listUp-before.listUp);
    while ((after.chatUp===before.chatUp || after.listUp===before.listUp) && performance.now()-from<12000) {
        await delay(100);
        after=await line("count");
    }
    console.log("New chat, list, refused, ms after screen",after.chatUp-before.chatUp,after.listUp-before.listUp,after.denied-before.denied,Math.round(performance.now()-from));
    if (after.denied!==before.denied || after.chatUp!==before.chatUp+1 || after.listUp!==before.listUp+1) throw new Error("drop");
    return after;
}
let stop: (() => void) | undefined;
try {
    process.env.CAVVY_SIMULATOR_PROXY = String(await line());
    say("Connect the XCTest touch and keyboard driver");
    simDriver=driver(sim);
    await simDriver.ready();
    say("Seed 600 sessions including a forty-turn conversation");
    const {longer, route, runway} = await history();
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
    const appPath=resolve("mobile/app/build/Build/Products/Debug-iphonesimulator/Cavvy.app");
    const installed=(await device("get_app_container",bundle,"app")).trim();
    const core=await Bun.file(join(installed,"Script/core.js")).text();
    if (!core || core!==await Bun.file("mobile/app/Script/core.js").text()) throw new Error("operation");
    console.log("Verified the installed core");
    let pid="";
    for(let i=0;i<4;i++) {
        say("Check unpaired startup "+(i+1));
        const before=performance.now();
        pid = await launch();
        console.log("Simulator launch command, ms",Math.round(performance.now()-before));
        try {
            await see("scanthecode");
        } catch(e) {
            const id=Number(pid.split(":").at(-1));
            // On an unpaired demo only. Report whitelisted symbols, never a stack dump.
            if(Number.isSafeInteger(id)&&id>1) {
                const sample=Bun.spawnSync(["sample",String(id),"1","10","-file",join(scratch,"sample")]);
                if(!sample.exitCode) {
                    const raw=await Bun.file(join(scratch,"sample")).text();
                    const keys=["cavvy.core","JavaScriptCore","CFRunLoopRun","mach_msg","Cavvy.Engine","Cavvy.Store","os_unfair_lock","dispatch_semaphore_wait","Cavvy.Live","pthread_mutex","network","JSC::"];
                    console.log("Thread sample:",keys.map(k=>k+" "+(raw.split(k).length-1)).join(", "));
                }
            }
            throw e;
        }
        console.log("Pairing on screen including OCR, ms",Math.round(performance.now()-before));
        if(i<3) { await device("terminate",bundle); await delay(900); }
    }
    say("Pair the simulator with the throwaway demo");
    const url = (await call("phones.showCode")).code.url;
    console.log("Has a relay", !!new URL(url).searchParams.get("r"));
    const stoppedAtPair=await line("halt");
    await action("pair", { url });
    for (let i = 0; i < 80; i++) {
        await delay(500);
        if ((await call("phones.state")).phones.length) { console.log("Phone paired"); break; }
        if(i===4 || i===24) await handleSheet(await screen());
    }
    say("The first list cannot get through");
    const deniedFirst=await see("tryagain");
    if(deniedFirst.includes("nosessionsyet") || (await line("count")).rejected<=stoppedAtPair.rejected) throw new Error("drop");
    const again = (await controls()).find(n=>n.label==="Try again" && n.role==="AXButton");
    if(!again)throw new Error("missing button");
    await line("resume");
    await tap(again.frame,"first list retry");
    await see("airport","boardingchecklist");
    say("The first list recovered without an empty history");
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
    await hide();
    await delay(3500);
    if (await launch() !== pid) throw new Error("relaunch");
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
    say("Read a reply just after a healthy change");
    await send("Your seat is ready");
    await delay(1600);
    const recent=await line("window");
    console.log("Last chat activity before the stall in ms",recent.sinceChat);
    if (recent.blocked!==1 || recent.chatChunks<=caughtUp.chatChunks || recent.sinceChat>7000) throw new Error("drop");
    await send("Boarding is open");
    const boardingNow = await see("boardingisopen","overview","keepmydraft");
    const recentBack = await line("count");
    if (recentBack.chatUp!==recent.chatUp+1 || recentBack.listUp!==recent.listUp || boardingNow.split("boardingisopen").length!==2) throw new Error("drop");
    say("The phone recovered the recently active chat and kept the list");
    say("Background the app and silently stop both phone streams");
    await hide();
    await delay(3500);
    const gone = await line("silent");
    console.log("Stalled streams",gone);
    if (gone.blocked < 2) throw new Error("drop");
    await send("Greetings from the crew");
    if (await launch() !== pid) throw new Error("relaunch");
    const seen = await see("fromthecrew", "overview", "keepmydraft");
    if (seen.split("fromthecrew").length !== 2) throw new Error("duplicate");
    const back = await line("count");
    console.log("After two silent streams",back);
    if (back.accepted < gone.accepted+2) throw new Error("drop");
    say("Background the app for 35 seconds, disconnect both streams and send a new turn");
    await hide();
    await delay(35000);
    const dropped = await line("drop");
    console.log("Phone sockets dropped",dropped.sockets);
    await send("Back from airplane mode");
    if (await launch() !== pid) throw new Error("relaunch");
    const text = await see("airplanemode", "keepmydraft", "overview");
    if (text.split("airplanemode").length !== 2) throw new Error("duplicate");
    say("Stop the app, block the connection and launch again offline");
    await hide();
    await delay(3000);
    await device("terminate",bundle);
    await line("halt");
    await send("Open after landing");
    const restarted=await launch();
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
    await bothBack(blocked);
    await waitSent();
    console.log("Phone send was accepted exactly once");
    say("Suspend the demo server including its transport while the iPhone is away");
    {
        const demoPid=Number(await Bun.file(join(scratch,"demo.pid")).text());
        if(!Number.isSafeInteger(demoPid) || demoPid<=1) throw new Error("operation");
        await hide();
        await delay(3500);
        const before=await line("count");
        let turn:Promise<void>;
        process.kill(demoPid,"SIGSTOP");
        try {
            turn=send("Ready for boarding");
            if (await launch()!==restarted) throw new Error("relaunch");
            await delay(8500);
            const during=await screen();
            copy();
            if (!during.includes("keepmydraft") || !during.includes("afterlanding") || during.includes("readyforboarding")) throw new Error("drop");
        } finally { process.kill(demoPid,"SIGCONT"); }
        say("Recover without a second sign-in attempt");
        await turn;
        const resumed=await see("readyforboarding","overview","keepmydraft");
        const after=await bothBack(before);
        console.log("Replacements on return",after.accepted-before.accepted,"upgrades",after.upgraded-before.upgraded,"refused",after.denied-before.denied);
        if (after.denied!==before.denied || after.upgraded<before.upgraded+2) throw new Error("drop");
        if(resumed.split("readyforboarding").length!==2) throw new Error("duplicate");
        await waitSent("Ready for boarding");
        console.log("The iPhone kept the draft visible and caught up once after the full outage");
    }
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
    const oldServer=process.env.DEMO_PREVIOUS_SERVER==="yes";
    const currentPage=oldServer ? await see("flightisontime") : await see("flightisontime","showearlier");
    const moved = await line("count");
    console.log("After switching chats",moved);
    if(moved.accepted!==stuck.accepted+1) throw new Error("drop");
    // An older server includes the preceding turn in the first page, even
    // when it's larger than the page. Scroll to it directly in that case.
    if (!oldServer || currentPage.includes("showearlier")) {
        say("Request earlier messages from the iPhone");
        const earlier=(await controls()).find(n=>n.label==="Show earlier" && n.role==="AXButton");
        if(!earlier) throw new Error("input");
        await tap(earlier.frame,"show earlier");
        await delay(4000);
    }
    for(let i=0; i<4 && !(await screen()).includes("boardingpass");i++){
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
    let picked="";
    for (const position of [.5,.93,.25]) {
        await see("airport","boardingchecklist");
        const adding = await simDriver.call({op:"newSession",position});
        console.log("New session target",position,adding);
        if (!adding.found || !adding.ready || adding.width<30 || adding.height<30) throw new Error("input");
        picked=await see("acmeplatform","mockopus");
        if (position===.25) break;
        await touch(.096,.099,"Back from New session");
        await see("airport","boardingchecklist");
        await open("cavvy://go/archived");
        await see("archived","projectnotes");
        await touch(.096,.099,"Back from Archived");
    }
    await action("fill",{text:"Find the departure time"});
    await see("findthedeparture","acmeplatform");
    const newSend = (await controls()).find(n=>n.label==="Send" && n.role==="AXButton");
    if(!newSend) throw new Error("input");
    await tap(newSend.frame,"send in recent folder");
    await see("findthedeparture","overview");
    say("Count the new sessions");
    const beforeNew = new Set(all.sessions.map((s:any)=>s.id));
    const fresh = (await call("sessions.list", {limit:310})).filter((s:any)=>!beforeNew.has(s.id));
    console.log("New sessions",fresh.length);
    if(fresh.length!==1) throw new Error("duplicate");
    say("Check the new session is under the picked project");
    // A project started in its own worktree has a new cwd. Its source must still
    // be the picked folder, not a different project that happens to share its name.
    const row = fresh[0];
    if (picked.includes("itsownworktree") && (!row.from || row.cwd===row.from)) throw new Error("operation");
    if (row.projectName!=="acme-platform" || realpathSync(row.from??row.cwd)!==realpathSync(cwd)) throw new Error("operation");
    say("Count the turns in the new session");
    const newTurns = (await call("session.open",{id:fresh[0].id})).turns;
    console.log("New turns",newTurns.length);
    if (newTurns.length!==1) throw new Error("duplicate");
    if (newTurns[0].prompt.text!=="Find the departure time") throw new Error("input");
    say("A single reply appeared in the chosen project");
    say("Open a chat created while the phone was off, before its row arrives");
    await hide();
    await delay(3200);
    await device("terminate",bundle);
    await line("halt");
    const later = (await call("session.create", {cwd})).state.id;
    await call("session.send",{id:later,text:"The new gate is ready"});
    const end=performance.now()+35000;
    while (performance.now()<end && !(await call("sessions.list",{})).some((s:any)=>s.id===later && s.status==="idle")) await delay(300);
    await call("session.rename",{id:later,title:"New gate"});
    // The simulator starts directly in that conversation, as from a notification.
    const coldBefore = await line("count");
    await open("cavvy://session/"+later);
    console.log("Offline attempts after launch",(await line("count")).rejected-coldBefore.rejected);
    await see("tryagain");
    if ((await line("count")).rejected<=coldBefore.rejected) throw new Error("drop");
    say("Restore connectivity without tapping Try again");
    await line("resume");
    const afterLink = await see("newgateisready","overview","acmeplatform");
    if (afterLink.includes("tryagain") || afterLink.split("newgateisready").length!==2) throw new Error("duplicate");
    say("The new row opened the right conversation on its own");
    say("Open the recovered conversation menu");
    await touch(.5,.099,"New gate");
    await see("rename","archive");
    await touch(.09,.82,"outside the menu");
    await see("newgateisready","overview","acmeplatform");
    say("Open another unseen chat and use Try again");
    await hide();
    await delay(3200);
    await device("terminate",bundle);
    const stopped = await line("halt");
    const retry = (await call("session.create", {cwd})).state.id;
    await call("session.send",{id:retry,text:"The flight landed"});
    const retryEnd=performance.now()+35000;
    while (performance.now()<retryEnd && !(await call("sessions.list",{})).some((s:any)=>s.id===retry && s.status==="idle")) await delay(300);
    await call("session.rename",{id:retry,title:"Arrival"});
    await open("cavvy://session/"+retry);
    await see("tryagain");
    const button = (await controls()).find(n=>n.label.toLowerCase()==="try again" && n.role==="AXButton");
    if (!button) throw new Error("missing button");
    if ((await line("count")).rejected<=stopped.rejected) throw new Error("drop");
    await line("resume");
    await tap(button.frame,"Try again");
    const retried = await see("theflightlanded","overview","arrival","acmeplatform");
    if (retried.includes("tryagain") || retried.split("theflightlanded").length!==2) throw new Error("duplicate");
    say("Try again opened the right conversation");
    say("Open a saved chat from a cold start while offline");
    await hide();
    await delay(3200);
    await device("terminate",bundle);
    await line("halt");
    await open("cavvy://session/"+id);
    const cold = await see("keepmydraftforlater","overview");
    if (cold.includes("tryagain")) throw new Error("drop");
    await send("Welcome to the airport");
    await line("resume");
    const warm = await see("welcometotheairport","overview");
    if (warm.split("welcometotheairport").length!==2) throw new Error("duplicate");
    say("The offline copy was readable and caught up once");
    say("Cut a long reply after the first 1400 bytes");
    await open("cavvy://home");
    await see("airport","boardingchecklist");
    await delay(1500);
    const cut = await line("cut");
    if(cut.windows!==1) throw new Error("drop");
    await open("cavvy://session/"+route);
    const result=await see("routeisconfirmed");
    const recovered=await line("count");
    console.log("Interrupted replies",recovered.interrupted-cut.interrupted,"upgrades",recovered.upgraded-cut.upgraded);
    if(recovered.interrupted!==cut.interrupted+1||recovered.upgraded!==cut.upgraded+1||recovered.denied!==cut.denied) throw new Error("drop");
    if(result.split("routeisconfirmed").length!==2) throw new Error("duplicate");
    say("The iPhone filled in the interrupted chat on its own");
    say("Leave an open pending and cut just the chat after an answered ping");
    await open("cavvy://home");
    await see("airport","boardingchecklist");
    await delay(1500);
    const holding = await line("one-pong");
    if (holding.windows !== 1) throw new Error("drop");
    await open("cavvy://session/"+runway);
    const runwayText = await see("therunwayisclear");
    const released = await line("count");
    console.log("Held chunks, pongs delivered, chat replacements, list replacements",released.held-holding.held,released.pongs-holding.pongs,released.chatUp-holding.chatUp,released.listUp-holding.listUp);
    if (released.held<=holding.held || released.pongs!==holding.pongs+1 || released.chatUp!==holding.chatUp+1 || released.listUp!==holding.listUp || released.denied!==holding.denied) throw new Error("drop");
    if (runwayText.split("therunwayisclear").length!==2) throw new Error("duplicate");
    say("The phone recovered the chat after an answered ping without dropping the list");
    say("Check a genuinely empty machine after a fresh install");
    await device("terminate",bundle);
    await device("uninstall",bundle);
    await device("install",appPath);
    const bare=mkdtempSync(join(process.env.RUNNER_TEMP!,"empty-demo-"));
    // Only the first demo goes over the line that can be switched off.
    process.env.CAVVY_SIMULATOR_EMPTY="yes";
    process.env.CAVVY_SIMULATOR_PROXY="0";
    const extra=await startDemoServer({dir:bare, token, dist:resolve("gui/dist"), timeoutMs:120000});
    try {
        await line("resume");
        const other=new WebSocket("ws://127.0.0.1:"+extra.port+"/ws",["cavvy.v1","auth."+token,"window."+crypto.randomUUID().replaceAll("-","")]);
        await new Promise<void>((ok,no)=>{other.onopen=()=>ok();other.onerror=()=>no(new Error("socket"));});
        const askEmpty=(method:string)=>new Promise<any>((ok,no)=>{
            const id=++n, timeout=setTimeout(()=>no(new Error("timeout")),30000);
            other.onmessage=e=>{
                const v=JSON.parse(String(e.data));
                if(v.id!==id)return;
                clearTimeout(timeout);
                if(v.error)no(new Error("rpc")); else ok(v.result);
            };
            other.send(JSON.stringify({id,method,params:{}}));
        });
        const empty=await askEmpty("sessions.lists");
        if(empty.sessions.length||empty.archived.length)throw new Error("fixture");
        await launch();
        await see("scanthecode");
        const pair=(await askEmpty("phones.showCode")).code.url;
        await action("pair",{url:pair});
        const shown=await see("nosessionsyet");
        if(shown.includes("tryagain") || shown.includes("connecting"))throw new Error("drop");
        say("Only the empty machine shows No sessions yet");
        say("Pair another machine whose sessions cannot get through");
        const first=await line("halt");
        const original=(await call("phones.showCode")).code.url;
        await action("pair",{url:original});
        await see("tryagain");
        if((await line("count")).rejected<=first.rejected)throw new Error("drop");
        await touch(.5,.099,"All sessions");
        await see("allmachines","cabin");
        const picked=await simDriver.call({op:"pick", label:"Cabin"});
        if(!picked.found)throw new Error("missing button");
        const selected=await see("cabin","nosessionsyet");
        if(selected.includes("connecting") || selected.includes("tryagain"))throw new Error("drop");
        say("The selected server reports its empty list with the other machine offline");
        await line("resume");
        other.close();
    } finally {extra.proc.kill();}
    say("Passed the iPhone connection checks on the shaped link");
    ws.close();
} catch (e) {
    const message = e instanceof Error && ["missing button","rpc","socket","screen","timeout","operation","mock","relaunch","drop","duplicate","input","early"].includes(e.message) ? e.message : "failure";
    console.error("Failed at",stage,message);
    try { await device("io", "screenshot", output); copy(); } catch {}
    process.exitCode = 1;
} finally { stop?.(); wire.terminate(); await simDriver?.stop(); }
// All history is synthetic and lives under this run's temporary demo home.
async function history() {
    const home = join(scratch,"home"), dir = join(scratch,"acme-platform");
    mkdirSync(home,{ recursive:true });
    mkdirSync(dir,{ recursive:true });
    process.env.CAVVY_HOME = home;
    const { Session } = await import("../src/agent/session");
    const { APP_VERSION } = await import("../src/config/paths");
    const archived:string[] = [];
    let route = "", runway = "";
    for (let i=0;i<598;i++) {
        const s=new Session({id:"history-"+i+"-"+crypto.randomUUID().slice(0,6), cwd:dir, createdAt: Date.now(),version:APP_VERSION});
        s.push({role:"user", content:[{type:"text",text:"Review the work in the example project"}]});
        s.setTitle("Project notes " + (i+1));
        if(i===596) {
            s.push({role:"assistant",content:[{type:"text",text:"The runway is clear."}],provider:"mock",model:"mock-opus",stopReason:"end_turn"});
            s.setTitle("Runway");
            runway=s.meta.id;
        }
        if(i===597) {
            // Many different rows so the response is long even with compression.
            const places = Array.from({length:380},(_,j)=> "Route "+(j+1)+" via gate "+((j*7927+13)%9001+1000)+" arrives at "+((j*113)%24).toString().padStart(2,"0")+":"+((j*11)%60).toString().padStart(2,"0")+".");
            const text=places.join("\n")+"\n\nThe route is confirmed.";
            s.push({role:"assistant",content:[{type:"text",text}],provider:"mock",model:"mock-opus",stopReason:"end_turn"});
            s.setTitle("Route details");
            route=s.meta.id;
        }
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
    return {longer:key, route, runway};
}
