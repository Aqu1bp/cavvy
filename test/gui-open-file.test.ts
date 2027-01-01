// A click on a file (gui/src/state/file-panel.ts openFile): the editor on this computer, the Files tab on a server.
// In a child process, so its stand-ins can't leak into other tests.

import { expect, test } from "bun:test";
import { join } from "path";

test("a server's file opens in the Files tab, this computer's in the editor", () => {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "fixtures/gui-open-file.ts")], { stdout: "pipe", stderr: "pipe" });
    expect({ code: r.exitCode, stderr: r.stderr.toString() }).toEqual({ code: 0, stderr: "" });
});
