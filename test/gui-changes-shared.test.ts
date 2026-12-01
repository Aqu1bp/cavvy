import { expect, test } from "bun:test";
import { fileURLToPath } from "url";

test("two views of a diff opened together share one answer; the title bar's count asks for no lines", async () => {
    // Solid's default server build does not run reactive effects: browser conditions, in a child (gui-changes-reconnect.test.ts).
    const child = Bun.spawn([process.execPath, "--no-env-file", "--conditions=browser", fileURLToPath(new URL("./fixtures/gui-changes-shared.ts", import.meta.url))], { stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
});
