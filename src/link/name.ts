// What this machine is called, to its owner: a Mac's name as System Settings has it ("Ada's MacBook Pro"), else its host name.

import { hostname } from "os";
import { childEnv } from "../util/env";

export function machineName(): () => string {
    let name = hostname().replace(/\.local$/, "") || "This computer";
    if (process.platform === "darwin")
        void (async () => {
            const p = Bun.spawn(["/usr/sbin/scutil", "--get", "ComputerName"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: childEnv() });
            const said = (await new Response(p.stdout).text()).trim();
            if ((await p.exited) === 0 && said) name = said.slice(0, 60);
        })().catch(() => undefined);
    return () => name;
}
