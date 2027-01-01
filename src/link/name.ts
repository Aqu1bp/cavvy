// What this machine is called, to its owner: a Mac's name as System Settings has it ("Ada's MacBook Pro"), else its host name.

import { hostname } from "os";
import { childEnv } from "../util/env";

/** Looked up when it's first asked for: nobody without a phone needs it. */
export function machineName(): () => Promise<string> {
    let name: Promise<string> | undefined;
    return () => (name ??= look());
}

async function look(): Promise<string> {
    if (process.platform === "darwin") {
        try {
            const p = Bun.spawn(["/usr/sbin/scutil", "--get", "ComputerName"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 2000, env: childEnv() });
            const said = (await new Response(p.stdout).text()).trim();
            if ((await p.exited) === 0 && said) return [...said].slice(0, 60).join("");
        } catch {
            // its host name, then
        }
    }
    return hostname().replace(/\.local$/, "") || "This computer";
}
