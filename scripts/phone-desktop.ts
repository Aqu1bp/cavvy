// Temporary packaged-app check with the same demo server and synthetic model as gui:demo.
import { mkdtempSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { startDemoServer } from "./demo-server";
const tmp = process.env.RUNNER_TEMP!;
const dir = mkdtempSync(join(tmp, "mac-return-")), project = join(dir,"acme-platform");
const report = join(dir, "state.json");
const capture = join(tmp, "mac-demo");
let stage = "";
const note = (v:string)=>console.log(stage=v);
const sleep = Bun.sleep;
async function wait(fn:()=>Promise<any>, ms=55000) {
    const until = performance.now()+ms;
    while(performance.now()<until) {
        const v = await fn().catch(()=>undefined);
        if(v) return v;
        await sleep(160);
    }
    throw new Error("timeout");
}
const stop:(()=>unknown)[]=[];
async function socket(url:string, protocols?:string[]) {
    const s=new WebSocket(url, protocols), pending = new Map<number, Function>();
    stop.push(()=>s.close());
    await new Promise((ok,no)=>{s.onopen=ok; s.onerror=no});
    let n=0;
    s.onmessage = (e) => {
        const data=JSON.parse(String(e.data));
        if (data.id) pending.get(data.id)?.(data);
    };
    return (method:string,params:object={}) => new Promise<any>((ok,no)=>{
        const id=++n;
        const timer=setTimeout(()=>{pending.delete(id);no(new Error("timeout"))},15000);
        pending.set(id, (v:any)=>{clearTimeout(timer);pending.delete(id);v.error ? no(new Error("call")):ok(v.result)});
        s.send(JSON.stringify({id,method,params}));
    });
}
try {
    note("Start the isolated project");
    mkdirSync(capture);
    const demo=await startDemoServer({dir,token:crypto.randomUUID().replaceAll("-",""),dist:resolve("gui/dist")});
    stop.push(()=>demo.proc.kill());
    note("Open the packaged Mac app");
    const app=Bun.spawn([process.argv[2]!, "--disable-backgrounding-occluded-windows"],{env:{
        ...process.env, CAVVY_HOME:join(dir,"home"),CAVVY_NO_KEYCHAIN:"1",CAVVY_ELECTRON_TEST_PORT:"9344",
        CAVVY_ELECTRON_USER_DATA:join(dir,"electron-data"),CAVVY_ELECTRON_CWD:project,CAVVY_ELECTRON_METRICS:report,
    },stdout:"ignore",stderr:"ignore"});
    stop.push(()=>app.kill());
    const page=await wait(async()=>((await (await fetch("http://127.0.0.1:9344/json/list")).json()) as any[]).find(t=>t.url.startsWith("cavvy://app")));
    const cdp=await socket(page.webSocketDebuggerUrl);
    const js = async(expression:string) => (await cdp("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true})).result?.value;
    const box = 'document.querySelector(\'textarea[aria-label="Message"]:not([data-parked] *)\')';
    const text = 'document.querySelector(".transcript:not([data-parked] *)")?.innerText';
    const click = async (sel:string) => {
        await wait(()=>js('!!('+sel+')?.getClientRects().length'));
        await js('('+sel+').scrollIntoView({block:"nearest"})');
        await sleep(350);
        const point = await js('(()=>{const r=('+sel+').getBoundingClientRect();return {x:r.x+r.width*.45,y:r.y+r.height*.5};})()');
        await cdp("Input.dispatchMouseEvent",{type:"mouseMoved",...point});
        await cdp("Input.dispatchMouseEvent",{type:"mousePressed",...point,button:"left",buttons:1,clickCount:1});
        await cdp("Input.dispatchMouseEvent",{type:"mouseReleased",...point,button:"left",clickCount:1});
    };
    const snap=async(name:string)=>{
        await sleep(650);
        const clip=await js('(()=>{const r=document.querySelector(".transcript:not([data-parked] *)").getBoundingClientRect();return {x:Math.ceil(r.x),y:Math.ceil(r.y),width:Math.floor(r.width)-1,height:Math.floor(innerHeight-r.y),scale:1}})()');
        const image=await cdp("Page.captureScreenshot",{format:"png",clip});
        await Bun.write(join(capture,name+".png"),Buffer.from(image.data,"base64"));
    };
    await wait(()=>js("!!"+box));
    const signed = await wait(async()=>{const v=(await Bun.file(report).json()).server;return v?.token && v});
    const call=await socket("ws://127.0.0.1:"+signed.port+"/ws",["cavvy.v1","auth."+signed.token,"window."+crypto.randomUUID().replaceAll("-","")]);
    note("Prepare two chats");
    await call("projects.trust",{path:project,trust:true});
    const seed=async(prompt:string,title:string)=>{
        const id=(await call("session.create",{cwd:project})).state.id;
        await call("session.send",{id,text:prompt});
        await wait(async () => (await call("sessions.list",{limit:30})).some((s:any)=>s.id===id&&s.status==="idle"));
        await call("session.rename",{id,title});
        await call("session.pin",{id,pinned:true});
        return id;
    };
    const first = await seed("Hello from the airport","Airport trip");
    const second = await seed("Hello from the crew","Flight crew");
    const select=async(id:string,prompt:string)=>{
        await click('document.querySelector(\'[data-session-row="'+id+'"] button.srow-main\')');
        await wait(()=>js('('+text+')?.includes("'+prompt+'") && ('+text+')?.toLowerCase().includes("quick overview")'));
    };
    const draft = async()=>wait(()=>js('('+box+')?.value === "Keep my draft"'));
    note("Read the first reply and type a draft");
    await select(first,"from the airport");
    await click(box);
    await cdp("Input.insertText",{text:"Keep my draft"});
    await draft();
    await snap("draft");
    note("Switch chats and check their composers stay separate");
    await select(second,"from the crew");
    await wait(()=>js('('+box+')?.value === ""'));
    await snap("second");
    note("Return to the first chat");
    await select(first,"from the airport");
    await draft();
    await snap("return");
    note("Reload and check the draft and conversation");
    await js('window.beforeReload=true');
    await cdp("Page.reload");
    await wait(()=>js('!window.beforeReload && ('+text+')?.includes("from the airport")'));
    await draft();
    await snap("reload");
    note("Send from another window and check for one new turn");
    await call("session.send",{id:first,text:"We have landed"});
    await wait(()=>js('('+text+')?.split("We have landed").length===2 && ('+text+')?.toLowerCase().split("quick overview").length===3'));
    await draft();
    await snap("after");
    console.log("Passed the packaged Mac conversation checks");
} catch {
    console.error("Failed at",stage);
    process.exitCode=1;
} finally {
    for(const end of stop.reverse()) try{ end() }catch{}
}
