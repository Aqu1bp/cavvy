// A long turn's work folding away starts thousands of short animations in one frame. Reading an element's animations
// costs more the more there are, so the listeners of animationstart read only an endless one's. In real Chrome:
// installed, or CAVVY_TEST_CHROME.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromeFixture } from "./helpers/chrome";

const chrome = [process.env.CAVVY_TEST_CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));
const lib = resolve(import.meta.dir, "../gui/src/lib");

const PAGE = `<!doctype html><style>
@keyframes short { from { opacity: 0.5 } }
@keyframes spin { to { rotate: 1turn } }
.row { animation: short 0.15s }
.spinner { width: 9px; height: 9px; animation: short 0.15s, spin 1s steps(10) infinite }
.light::after { content: "x"; animation: spin 1s steps(10) infinite }
</style><div id="rows"></div><i id="result"></i><script type="module" src="/fixture.js"></script>`;

const FIXTURE = `
import { gateLoops } from ${JSON.stringify(join(lib, "loops.ts"))};
import { alignAnimations, STEP_MS } from ${JSON.stringify(join(lib, "stream-clock.ts"))};
const result = document.getElementById("result"), rows = document.getElementById("rows");
const say = (status, message) => { result.textContent = message; result.dataset.status = status; };
let reads = 0, started = 0;
const read = Element.prototype.getAnimations;
Element.prototype.getAnimations = function (o) { reads++; return read.call(this, o); };
alignAnimations();
gateLoops();
document.addEventListener("animationstart", () => started++);
const until = async (n) => { while (started < n) await new Promise((r) => setTimeout(r, 20)); };
try {
    rows.innerHTML = '<p class="row">x</p>'.repeat(2000);
    await until(2000);
    if (reads) throw new Error(reads + " reads of the animations for 2000 short ones");
    // An endless one, beside a short one or on a pseudo-element, is still put on the grid.
    rows.innerHTML = '<div class="spinner"></div><p class="light"></p>';
    await until(2003);
    const spins = document.getAnimations().filter((a) => a.animationName === "spin");
    if (spins.length !== 2) throw new Error(spins.length + " endless animations");
    for (const a of spins) if (typeof a.startTime !== "number" || a.startTime % STEP_MS) throw new Error("off the grid: " + a.startTime);
    // And watched: scrolled out of view, it stops.
    rows.style.marginTop = "9999px";
    for (let i = 0; i < 100 && rows.querySelectorAll("[data-loop-out]").length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    if (rows.querySelectorAll("[data-loop-out]").length !== 2) throw new Error("an endless animation out of view isn't stopped");
    say("ok", "ok");
} catch (e) { say("failed", String(e?.stack ?? e)); }
`;

test.skipIf(!chrome)("thousands of short animations starting at once aren't read one by one, and endless ones are still held to the grid and stopped out of view", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "cavvy-animation-starts-"));
    let browser: ReturnType<typeof Bun.spawn> | undefined;
    let server: ReturnType<typeof Bun.serve> | undefined;
    try {
        const entry = join(scratch, "fixture.ts");
        await Bun.write(entry, FIXTURE);
        const built = await Bun.build({
            entrypoints: [entry], target: "browser",
            // What they import of the rest of the app: a browser's window, and nothing to log.
            plugins: [{ name: "alone", setup: (b) => void b.onLoad({ filter: /gui\/src\/lib\/(platform|problems)\.ts$/ }, () => ({ loader: "ts", contents: "export const electron = undefined; export const reportProblem = () => {};" })) }],
        });
        if (!built.success) throw new Error(built.logs.join("\n"));
        const code = await built.outputs[0]!.text();
        server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => new URL(r.url).pathname === "/fixture.js"
            ? new Response(code, { headers: { "content-type": "text/javascript" } })
            : new Response(PAGE, { headers: { "content-type": "text/html" } }) });
        const profile = join(scratch, "chrome");
        browser = Bun.spawn([
            chrome!, "--headless", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
            ...(process.getuid?.() === 0 || process.env.CI ? ["--no-sandbox"] : []),
            `--user-data-dir=${profile}`, "--remote-debugging-port=0",
        ], { stdout: "ignore", stderr: "ignore" });
        const got = await chromeFixture(browser, profile, `http://127.0.0.1:${server.port}/`, { startupMs: 90_000, fixtureMs: 30_000 });
        expect(got).toEqual({ status: "ok", message: "ok" });
    } finally {
        browser?.kill();
        await browser?.exited;
        await server?.stop(true);
        rmSync(scratch, { recursive: true, force: true });
    }
}, 130_000);
