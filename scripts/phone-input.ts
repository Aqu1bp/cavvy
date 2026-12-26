import { join } from "node:path";

export function driver(sim:string){
    let active=false, stopped=false;
    let waiting: {request:object; finish:(result:any)=>void} | undefined;
    let answer: ((result:any)=>void) | undefined;
    // Only actions with known labels and coordinates. No pairing data or ids.
    const http = Bun.serve({
        hostname:"127.0.0.1", port:57727,
        async fetch(req) {
            if(req.method!=="POST" || new URL(req.url).pathname!=="/input") return new Response(null,{status:404});
            const r = await req.json() as any;
            if(r.ready) active = true;
            answer?.(r);
            answer = undefined;
            const pending = waiting;
            waiting=undefined;
            if (pending) answer=pending.finish;
            return Response.json(stopped?{op:"done"}:pending?.request??{op:"wait"});
        }
    });
    const log=Bun.file(join(process.env.RUNNER_TEMP!,"phone-input.log"));
    const p=Bun.spawn(["xcodebuild","-project","Cavvy.xcodeproj","-scheme","PhoneCheck","-configuration","Debug","-skipPackagePluginValidation","-derivedDataPath","build","-destination","platform=iOS Simulator,id="+sim,"-parallel-testing-enabled","NO","-quiet","test-without-building"],{
        cwd:"mobile/app",stdout:log,stderr:"pipe"
    });
    const errors=new Response(p.stderr).text();
    async function check(){
        if(p.exitCode==null || p.exitCode===0) return;
        const diagnostics=(await log.text())+"\n"+await errors;
        console.log("Input driver exit",p.exitCode, ["Unable to find","failed to launch","connection was lost","offline","no test","does not exist","unavailable","could not connect","connection refused","keyboard","is not hittable","synthesize","not running","Failed to install","Test runner","App Transport Security","timeout","NSURLErrorDomain","could not be opened","does not contain","detached","unexpected","did not match","cancelled","not authorized","timed out","HTTP","active application","interaction","SIGTERM","foreground","interrupt","waited","server","expired","network","crash","Lost connection","XCTRunner","has focus","XCUIApplication","Failed to get","lost the connection","session task","Failed to tap"].filter(w=>diagnostics.toLowerCase().includes(w.toLowerCase())).join(" "));
    }
    return {
        async ready(){
            const end=performance.now()+260000;
            while(!active && p.exitCode==null && performance.now()<end) await Bun.sleep(500);
            if(!active) throw new Error("input");
        },
        async call(request:object){
            const result = new Promise<any>(finish=>{waiting={request,finish}});
            const end=performance.now()+50000;
            while((waiting||answer) && p.exitCode==null && performance.now()<end) await Bun.sleep(100);
            if (waiting||answer) throw new Error("input");
            return result;
        },
        async stop(){
            stopped = true;
            const end=performance.now()+40000;
            while(p.exitCode==null && performance.now()<end) await Bun.sleep(500);
            if(p.exitCode==null) p.kill();
            http.stop(true);
            await check();
            if (p.exitCode!==0) process.exitCode = 1;
        }
    }
}
