import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("a plan limit's card asks for the accounts once each time it has something to offer, whatever the clock does", async () => {
    // Solid's browser build, kept apart from the server tests' module resolution.
    const fixture = fileURLToPath(new URL("./fixtures/gui-limit-asks.ts", import.meta.url));
    const child = Bun.spawn([process.execPath, "--no-env-file", "--conditions=browser", "test", fixture], { stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, output: code ? stdout + stderr : "" }).toEqual({ code: 0, output: "" });
});
