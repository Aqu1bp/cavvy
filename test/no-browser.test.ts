// A sign-in started from another device: nothing it runs opens a browser on this one.
import { afterAll, expect, test } from "bun:test";
import { existsSync } from "fs";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { withoutBrowser } = await import("../src/util/no-browser");
afterAll(() => iso.cleanup());

test("BROWSER does nothing, and on a Mac neither does `open`", async () => {
    for (let i = 0; i < 2; i++) {
        const env = withoutBrowser({ PATH: "/usr/bin:/bin", KEPT: "yes" });
        expect(env.KEPT).toBe("yes");
        expect(existsSync(env.BROWSER!)).toBe(true);
        if (process.platform !== "darwin") continue;
        // Not the Mac's own, which would complain that there's no such file.
        const p = Bun.spawnSync(["/bin/sh", "-c", "open /no/such/page && echo quiet"], { env });
        expect([p.stdout.toString(), p.stderr.toString()]).toEqual(["quiet\n", ""]);
        expect(env.PATH!.endsWith(":/usr/bin:/bin")).toBe(true);
    }
});
