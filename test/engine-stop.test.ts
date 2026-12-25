// The server stops (src/server/engine.ts): what its parts held for a window or another machine is let go of.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { Engine } = await import("../src/server/engine");
const was = process.env.CAVVY_SSH;
afterAll(() => {
    if (was === undefined) delete process.env.CAVVY_SSH;
    else process.env.CAVVY_SSH = was;
    iso.cleanup();
});

/** An ssh that only holds the port it's told to bring here, as a tunnel does. */
function holdingSsh(): { pid(): number } {
    const dir = tempDir();
    writeFileSync(join(dir, "hold.ts"), `const [, port] = process.argv[process.argv.indexOf("-L") + 1].split(":");
Bun.listen({ hostname: "127.0.0.1", port: Number(port), socket: { data() {} } });
await Bun.write(${JSON.stringify(join(dir, "pid"))}, String(process.pid));
`);
    writeFileSync(join(dir, "ssh"), `#!/bin/sh\nBUN_BE_BUN=1 exec ${JSON.stringify(process.execPath)} --no-env-file ${JSON.stringify(join(dir, "hold.ts"))} "$@"\n`);
    chmodSync(join(dir, "ssh"), 0o755);
    process.env.CAVVY_SSH = join(dir, "ssh");
    return { pid: () => (existsSync(join(dir, "pid")) ? Number(readFileSync(join(dir, "pid"), "utf8")) : 0) };
}
const running = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};
async function until(what: string, ok: () => boolean) {
    for (let i = 0; i < 200; i++) {
        if (ok()) return;
        await Bun.sleep(25);
    }
    throw new Error(`Timed out waiting for ${what}`);
}

test("a port brought here for a sign-in goes with its last card, and with the server", async () => {
    const free = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = free.port;
    free.stop(true);
    const engine = new Engine({ startCwd: tempDir() });
    const windows = [1, 2].map(() => ({ subs: new Set<string>(), send() {} }) as never);
    for (const w of windows) engine.clients.add(w);
    const server = { name: "far", destination: "dev@far.example", addedAt: "" };
    const ssh = holdingSsh();
    await engine.mcpSignIns.forward(windows[0]!, server, port);
    await engine.mcpSignIns.forward(windows[1]!, server, port);
    const first = ssh.pid();
    expect(running(first)).toBe(true);
    // One window's card goes: the other still has it. Then the other's.
    engine.mcpSignIns.unforward(windows[0]!, "far", port);
    await Bun.sleep(50);
    expect(running(first)).toBe(true);
    engine.dropClient(windows[1]!);
    await until("the port to be let go of", () => !running(first));

    const again = holdingSsh();
    await engine.mcpSignIns.forward(windows[0]!, server, port);
    const second = again.pid();
    expect(running(second)).toBe(true);
    await engine.stop();
    await until("the port to be let go of", () => !running(second));
});

test("what a session waits for from another machine is answered as the server stops", async () => {
    const engine = new Engine({ away: true, startCwd: tempDir() });
    const mac = { subs: new Set<string>(), send() {} } as never;
    engine.clients.add(mac);
    engine.peers.join(mac);
    engine.lending.setLender(mac, ["simulator"], false, "default");
    const reading = engine.peers.farPeers()!.read("mac/one").then(() => "answered", (e: Error) => e.message);
    const lent = engine.lending.borrow({ id: "s1", title: "t", firstPrompt: () => undefined, ws: { cwd: "/srv/app" }, toolState: {} } as never, "SimulatorSnapshot", {}, new AbortController().signal, "default");
    await engine.stop();
    expect(await reading).toContain("went away before it answered");
    expect(await lent).toMatchObject({ isError: true });
    engine.lending.setLender(mac, [], true);
});
