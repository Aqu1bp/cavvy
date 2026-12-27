// bun --no-env-file scripts/find-bench.ts [gui/dist core.js]
// One match is in the loaded tail. The other is on an earlier page.
// Delay only session.find, leaving the real loader, renderer and index intact.
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromeFixture } from "../test/helpers/chrome";
import { startMachine, startPhone, until } from "../test/helpers/phone-core";

async function inWindow() {
    const result = document.createElement("div");
    result.id = "result";
    try {
        const wait = async (test: () => unknown) => {
            for (let i = 0; i < 2000; i++) {
                if (test()) return;
                await new Promise((r) => setTimeout(r, 5));
            }
            throw Error(String(test));
        };
        const type = (selector: string, text: string) => {
            const field = document.querySelector<HTMLInputElement>(selector)!;
            field.value = text;
            field.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const search = () => document.querySelector<HTMLButtonElement>('.nav-row[title^="Search"]');
        await wait(() => search() && document.body.innerText.includes("Sample"));
        search()!.click();
        await wait(() => document.querySelector(".pal-input input"));
        type(".pal-input input", "saffron");
        await wait(() => document.querySelector(".pal-snippet mark"));
        document.querySelector<HTMLButtonElement>(".pal-row")!.click();
        const status = () => document.querySelector(".findbar-count")?.textContent ?? "";
        await wait(() => status() === "1 of 1");
        type(".findbar input", "");
        await wait(() => !status());
        const start = performance.now();
        type(".findbar input", "green");
        await wait(() => /^[12] of /.test(status()));
        const first = performance.now() - start;
        await wait(() => status() === "2 of 2");
        result.textContent = JSON.stringify({ first, both: performance.now() - start });
        result.dataset.status = "ok";
    } catch (e) { result.dataset.status = "failed"; result.textContent = String(e); }
    document.body.append(result);
}

async function onPhone(m: Awaited<ReturnType<typeof startMachine>>) {
    const p = startPhone(m);
    try {
        await until(() => p.views.get("list")?.rows.length);
        const id = m.older[0]!;
        for (const name of ["session", "inside"]) p.tell("open", name, name, JSON.stringify({ id }));
        await p.run("activate", { id });
        await until(() => p.views.get("session")?.cwd);
        const start = performance.now();
        await p.run("inside", { id, text: "green" });
        await until(() => p.views.get("inside")?.n);
        const first = performance.now() - start;
        await until(() => p.views.get("inside")?.label === "2 of 2");
        return { first, both: performance.now() - start };
    } finally { p.end(); }
}

const [dist = "gui/dist", core] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), "find-"));
try {
    const staticDir = join(dir, "dist");
    cpSync(dist, staticDir, { recursive: true });
    const index = join(staticDir, "index.html");
    await Bun.write(index, (await Bun.file(index).text()).replace("</body>", '<script src="./bench.js"></script></body>'));
    await Bun.write(join(staticDir, "bench.js"), `(${inWindow})()`);
    const conversation = ["green", ...Array(300).fill("Other words."), "saffron and green"];
    const m = await startMachine({ older: 1, archived: 0, titles: ["Sample"], conversations: [conversation] }, { staticDir });
    try {
        if (core) m.script = await Bun.file(core).text();
        const handle = m.engine.handle.bind(m.engine);
        let calls = 0, delay = 0;
        m.engine.handle = async (client, name, p) => {
            if (name === "session.find" && (p as { query: string }).query === "green") {
                calls++;
                if (delay) await Bun.sleep(delay);
            }
            return handle(client, name, p);
        };
        for (delay of [0, 300]) {
            calls = 0;
            console.log("Phone", delay, await onPhone(m), { calls });
            calls = 0;
            const profile = join(dir, "profile-" + delay);
            const chrome = process.env.CAVVY_TEST_CHROME ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome");
            const browser = Bun.spawn([chrome, "--headless", "--no-first-run", "--disable-background-networking", "--window-size=1200,800", `--user-data-dir=${profile}`, "--remote-debugging-port=0"], { stdout: "ignore", stderr: "ignore" });
            try {
                const r = await chromeFixture(browser, profile, m.loginUrl(), { startupMs: 30000, fixtureMs: 30000 });
                if (r.status !== "ok") throw Error(r.message);
                console.log("Desktop", delay, JSON.parse(r.message), { calls });
            } finally { browser.kill(); await browser.exited; }
        }
    } finally { await m.stop(); }
} finally { rmSync(dir, { recursive: true, force: true }); }
