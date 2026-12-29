import { expect, test } from "bun:test";

test("the rewind dialog reads the current session and only confirms the selected plan", () => {
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "--conditions=browser", "test", new URL("./fixtures/gui-rewind-dialog.ts", import.meta.url).pathname], {
        timeout: 15000,
    });
    expect({ code: result.exitCode, output: result.stderr.toString() }).toMatchObject({ code: 0 });
});
