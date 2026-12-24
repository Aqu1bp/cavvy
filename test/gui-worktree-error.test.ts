// The error of a chat from Home that couldn't get a worktree of its own is about the message still in that Home's box:
// it goes once that no longer holds, not only when it's dismissed.

import { expect, test } from "bun:test";
import { fileURLToPath } from "url";

test("the error of a worktree that couldn't be made goes once it's over", async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", "--conditions=browser", "test", fileURLToPath(new URL("./fixtures/gui-worktree-error.ts", import.meta.url))], { stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(`${out}\n${err}`);
    expect(err).toContain("4 pass");
}, 30_000);
