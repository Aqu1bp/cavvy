// Each blink of the caret has the whole window put on screen again, so it stops once nobody has typed for a while
// (lib/caret.ts), and starts with the next key. In real Chrome: installed, or CAVVY_TEST_CHROME.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromeFixture } from "./helpers/chrome";

const chrome = [process.env.CAVVY_TEST_CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));
const lib = resolve(import.meta.dir, "../gui/src/lib");

const PAGE = `<!doctype html><textarea id="box"></textarea><textarea id="other"></textarea><button id="button">x</button>
<i id="result"></i><script type="module" src="/fixture.js"></script>`;

const FIXTURE = `
import { restCaret } from ${JSON.stringify(join(lib, "caret.ts"))};
const $ = (id) => document.getElementById(id), result = $("result");
const say = (status, message) => { result.textContent = message; result.dataset.status = status; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const blinks = (id) => getComputedStyle($(id)).caretAnimation !== "manual";
const until = async (what, ok) => { for (let i = 0; !ok(); i++) { if (i > 250) throw new Error("never: " + what); await wait(20); } };
const key = () => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
const check = (what, ok) => { if (!ok) throw new Error(what); };
try {
    check("this Chrome can't hold the caret still", CSS.supports("caret-animation", "manual"));
    restCaret(400);
    $("box").focus();
    check("still at once", blinks("box"));
    await until("it stops", () => !blinks("box"));
    key();
    check("a key doesn't start it again", blinks("box"));
    // Written in for longer than the wait: it never stops.
    for (let i = 0; i < 20; i++) { await wait(40); key(); check("it stops while someone types", blinks("box")); }
    await until("it stops again", () => !blinks("box"));
    // The next field blinks, and the one left isn't kept still.
    $("other").focus();
    check("the field gone to is still", blinks("other"));
    check("the field left stays still", blinks("box"));
    await until("the other one stops", () => !blinks("other"));
    $("other").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    check("a click doesn't start it again", blinks("other"));
    // Nowhere to write: nothing on the page is touched.
    $("button").focus();
    await wait(700);
    check("set where there's no caret", !document.querySelector("[style]:not([style=''])") && !document.documentElement.getAttribute("style"));
    say("ok", "ok");
} catch (e) { say("failed", String(e?.stack ?? e)); }
`;

test.skipIf(!chrome)("the caret stops blinking once nobody types, and a key, a click or another field starts it again", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "cavvy-caret-"));
    let browser: ReturnType<typeof Bun.spawn> | undefined;
    let server: ReturnType<typeof Bun.serve> | undefined;
    try {
        const entry = join(scratch, "fixture.ts");
        await Bun.write(entry, FIXTURE);
        const built = await Bun.build({
            entrypoints: [entry], target: "browser",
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
