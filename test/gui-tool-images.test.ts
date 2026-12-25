// Images a call's result brought (gui/src/state/images.ts): whole for the viewer, a thumbnail for the row.

import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("a row asking for a thumbnail while the viewer's image is on its way: both come", () => {
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", String.raw`
        import { expect, mock } from "bun:test";
        let answer;
        mock.module("./src/state/handles", () => ({ handleFor: () => undefined }));
        mock.module("./src/state/app", () => ({ overLink: () => false, editorReaches: () => true, openFileLabel: () => "Open in editor", rpc: { call: () => new Promise((r) => (answer = r)) } }));
        mock.module("./src/state/changes", () => ({ sessionReadReady: () => true }));
        mock.module("./src/lib/thumbnail", () => ({ thumbnail: async () => "data:thumb" }));
        mock.module("./src/lib/rpc", () => ({ RpcError: class extends Error {} }));
        const { toolImage, toolThumb } = await import("./src/state/images");
        // The row's thumbnail isn't kept (dropped past the cache's size), the viewer asks, then a row is drawn.
        const whole = toolImage("s", "k");
        const thumb = toolThumb("s", "k");
        answer({ mediaType: "image/png", data: "iVBORw0KGgo=" });
        const got = await Promise.race([Promise.all([whole, thumb]), new Promise((r) => setTimeout(() => r("neither came"), 1000))]);
        expect(got).toEqual([{ mediaType: "image/png", data: "iVBORw0KGgo=", thumb: "data:thumb" }, "data:thumb"]);
        process.exit(0);
    `], { cwd: resolve(import.meta.dir, "../gui"), stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
});
