import { expect, test } from "bun:test";

test("the setup screen, with Solid client reactivity", () => {
    // Keep browser module resolution isolated from the server test suite.
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "--conditions=browser", "test", new URL("./fixtures/gui-setup-screen.ts", import.meta.url).pathname], {
        timeout: 20000,
    });
    expect({ code: result.exitCode, output: result.stderr.toString() }).toMatchObject({ code: 0 });
});
