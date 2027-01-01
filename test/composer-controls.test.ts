import { expect, test } from "bun:test";
import { join } from "node:path";
import { parseRules } from "./helpers/contrast";

test("composer menu semantics, IME, stale searches, history and session focus", async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", "--conditions=browser", join(import.meta.dir, "fixtures", "composer-controls.ts")], { stdout: "pipe", stderr: "pipe" });
    const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: "", stderr: "" });
});

test("the focus shadow transitions only while the composer is visible", async () => {
    const rules = parseRules(await Bun.file(new URL("../gui/src/styles/composer.css", import.meta.url)).text());
    const transition = (selector: string) => rules.find((r) => r.selectors.includes(selector))?.decls.get("transition");
    expect(transition(".composer")).toContain("box-shadow");
    expect(transition(".stage-pane[data-parked] .composer")).toBe("none");
});
