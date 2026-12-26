// The simulator demo only. The server's phone port points here. The Mac side of the
// demo continues to run locally when the phone loses connectivity.
import { createServer, connect, type Socket } from "node:net";
let dest = 0, online = true, accepted = 0, rejected = 0, upgraded = 0, denied = 0;
const sockets = new Set<Socket>(), blocked = new Set<Socket>(), windows = new Set<Socket>();
// Deliver only the start of the next long answer on the current window.
const cutAfter = new Map<Socket,number>();
// Hold a chat's response while a transport check succeeds. Then lose
// just this stream before the app can receive its pending answer.
const onePong = new Set<Socket>();
let pongs = 0, held = 0;
let interrupted=0, chatUp=0, listUp=0;
let lastChat=0, chatChunks=0;
function pipe() {
    let free = 0;
    const pending: { at:number; part:Buffer; local:Socket; dest:Socket }[] = [];
    const drain = () => {
        while (pending.length && pending[0].at <= performance.now()) {
            const {local,dest,part} = pending.shift()!;
            if (!online || local.destroyed || dest.destroyed || blocked.has(local)) continue;
            if (local === dest && windows.has(local)) {
                lastChat = performance.now();
                chatChunks++;
            }
            if (local === dest && onePong.has(local)) {
                if (part[0]===0x8a && part[1]===part.length-2 && part.length<=127) {
                    dest.write(part);
                    pongs++;
                    onePong.delete(local);
                    blocked.add(local);
                } else held++;
                continue;
            }
            const left = local===dest ? cutAfter.get(local) : undefined;
            if(left===undefined) dest.write(part);
            else {
                dest.write(part.subarray(0,left));
                if(part.length>=left) {
                    blocked.add(local); interrupted++; cutAfter.delete(local);
                } else cutAfter.set(local, left-part.length);
            }
        }
        if (pending.length) setTimeout(drain,Math.max(1,Math.ceil(pending[0].at-performance.now())));
    };
    return (data: Buffer, local: Socket, dest: Socket) => {
        if (blocked.has(local)) return;
        const start = !pending.length;
        for (let i = 0; i < data.length; i += 1200) {
            const part = Buffer.from(data.subarray(i, i + 1200));
            const now = performance.now();
            free = Math.max(free, now) + part.length * 8 / 128;
            pending.push({at:free+150,local,dest,part});
        }
        if (start) drain();
    };
}
const up = pipe(), down = pipe();
const server = createServer((local) => {
    if (!dest || !online) { rejected++; local.destroy(); return; }
    const remote = connect(dest, "127.0.0.1");
    const end = () => {
        sockets.delete(local);
        blocked.delete(local);
        cutAfter.delete(local);
        onePong.delete(local);
        windows.delete(local);
        local.destroy();
        remote.destroy();
    };
    sockets.add(local);
    accepted++;
    remote.once("data", b => {
        const code=b.toString("ascii",9,12);
        if(code==="101") {
            upgraded++;
            if (windows.has(local)) chatUp++;
            else listUp++;
        }
        if(code==="401" || code==="403") denied++;
    });
    local.once("data", (b) => { if (b.toString("ascii", 0, 8) === "GET /ws ") windows.add(local); });
    local.setNoDelay().on("error",end).on("close",end).on("data", b => up(b,local,remote));
    remote.setNoDelay().on("error",end).on("close",end).on("data", b => down(b,local,local));
});
server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    postMessage(address && typeof address !== "string" && address.port);
});
onmessage = ({data}) => {
    if (typeof data === "number") dest = data;
    if (data === "resume") online = true;
    if (data === "halt") online = false;
    if (data === "silent" || data === "window") {
        for (const s of (data === "silent" ? sockets : windows)) blocked.add(s);
    }
    if(data==='cut') for(const s of windows) cutAfter.set(s,1400);
    if(data==='one-pong') for(const s of windows) onePong.add(s);
    const status = { interrupted, sockets:sockets.size, windows:windows.size, blocked:blocked.size, accepted,rejected,upgraded,denied,chatUp,listUp,pongs,held,
        sinceChat: Math.round(performance.now()-lastChat), chatChunks };
    if (data === "drop" || !online) for (const s of sockets) s.destroy();
    postMessage(status);
};
