// bun --no-env-file scripts/completion-bench.ts [old-gui-dist old-core.js [--legacy]]
// Use --legacy only for builds with the former one-shot phone action.
// The same @ query and two / openings in the built desktop window and the bundled phone
// core, with and without a 300 ms wait at the server. Only the two lookups
// have synthetic replies. Bytes are UTF-8 of params and results before framing.
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromeFixture } from "../test/helpers/chrome";
import { startMachine, startPhone, until } from "../test/helpers/phone-core";

async function windowTrace(keys: string[], pause: number) {
    const wait = async (test: () => unknown) => {
        for (let i = 0; i < 1000; i++) {
            if (test()) return;
            await new Promise((r) => setTimeout(r, 5));
        }
        throw Error(String(test));
    };
    const el = document.createElement("div");
    el.id = "result";
    try {
        const start = () => document.querySelector<HTMLButtonElement>('.nav-row[title^="Search"]');
        await wait(() => start() && document.body.textContent?.includes("Sample"));
        start()!.click();
        await wait(() => document.querySelector(".pal-input input"));
        const input = document.querySelector<HTMLInputElement>(".pal-input input")!;
        input.value = "Sample";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await wait(() => document.querySelector(".pal-label")?.textContent === "Sample");
        document.querySelector<HTMLButtonElement>(".pal-row")!.click();
        await wait(() => document.querySelector(".transcript") && document.querySelector(".stage-pane .composer-field textarea"));
        const ta = document.querySelector<HTMLTextAreaElement>(".stage-pane .composer-field textarea")!;
        await new Promise((r) => setTimeout(r, 300));
        ta.focus();
        let at = 0;
        for (const key of keys) {
            if (at) await new Promise((r) => setTimeout(r, pause));
            at = performance.now();
            ta.value = key;
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        }
        await wait(() => document.querySelector(".suggest-name")?.textContent === "auth0.ts");
        const waitMs = Math.round(performance.now() - at);
        const slashMs = [];
        for (let i = 0; i < 2; i++) {
            ta.value = "";
            ta.dispatchEvent(new Event("input", { bubbles: true }));
            await wait(() => !document.querySelector(".suggest-name"));
            const t = performance.now();
            ta.value = "/";
            ta.dispatchEvent(new Event("input", { bubbles: true }));
            await wait(() => document.querySelector(".suggest-name"));
            slashMs.push(Math.round(performance.now() - t));
            await new Promise((r) => setTimeout(r, 400));
        }
        el.textContent = JSON.stringify({ waitMs, slashMs });
        el.dataset.status = "ok";
    } catch (e) { el.dataset.status = "failed"; el.textContent = String(e); }
    document.body.append(el);
}

type Machine = Awaited<ReturnType<typeof startMachine>>;
async function phoneTrace(m: Machine, keys: string[], pause: number) {
    const p = startPhone(m);
    try {
        await until(() => p.views.get("list")?.rows.length);
        const id = m.older[0]!;
        p.tell("open", "session", "session", JSON.stringify({ id }));
        await p.run("activate", { id });
        await until(() => p.views.get("session")?.cwd);
        const done = Promise.withResolvers<void>();
        let slash: { rev: number; resolve: () => void } | undefined;
        if (!legacy) {
            const set = p.views.set.bind(p.views);
            p.views.set = (key, v) => {
                if (key === "menu" && v.rev === keys.length && v.picks[0]?.name === "auth0.ts") done.resolve();
                if (key === "menu" && slash && v.rev === slash.rev && v.picks?.length) slash.resolve();
                return set(key, v);
            };
            p.tell("open", "menu", "completions", JSON.stringify({ id, draft: id }));
        }
        let at = 0, rev = 0;
        for (const text of keys) {
            if (at) await Bun.sleep(pause);
            at = performance.now();
            const input = { text, cursor: text.length, rev: ++rev };
            if (legacy) void p.run("complete", { id, ...input }).then((rows) => { if (rows[0]?.name === "auth0.ts") done.resolve(); });
            else p.tell("call", 0, "complete:menu", JSON.stringify(input));
        }
        const timer = setTimeout(() => done.reject(new Error("Missing final file")), 5000);
        try { await done.promise; } finally { clearTimeout(timer); }
        const waitMs = Math.round(performance.now() - at);
        const slashMs = [];
        for (let i = 0; i < 2; i++) {
            const input = { text: "/", cursor: 1, rev: ++rev };
            const t = performance.now();
            if (legacy) {
                const rows = await p.run("complete", { id, ...input });
                if (!rows.length) throw Error("Missing commands");
            } else {
                const next = Promise.withResolvers<void>();
                slash = { rev, resolve: next.resolve };
                const timeout = setTimeout(() => next.reject(new Error("Missing commands")), 5000);
                p.tell("close", "menu");
                p.tell("open", "menu", "completions", JSON.stringify({ id, draft: id }));
                p.tell("call", 0, "complete:menu", JSON.stringify(input));
                try { await next.promise; } finally { clearTimeout(timeout); }
            }
            slashMs.push(Math.round(performance.now() - t));
            await Bun.sleep(400);
        }
        return { waitMs, slashMs };
    } finally { p.end(); }
}

async function bench(side: "Phone" | "Desktop", dist: string, core: string, rtt: number, pause: number) {
    const dir = mkdtempSync(join(tmpdir(), "completions-"));
    const keys = ["@", "@a", "@au", "@aut", "@auth"];
    try {
        const staticDir = join(dir, "dist");
        cpSync(dist, staticDir, { recursive: true });
        const index = join(staticDir, "index.html");
        await Bun.write(index, (await Bun.file(index).text()).replace("</body>", '<script src="./bench.js"></script></body>'));
        await Bun.write(join(staticDir, "bench.js"), `(${windowTrace})(${JSON.stringify(keys)}, ${pause})`);
        const m = await startMachine({ older: 1, archived: 0, titles: ["Sample"], conversations: [["Ready"]] }, { staticDir });
        try {
            if (core) m.script = await Bun.file(core).text();
            const handle = m.engine.handle.bind(m.engine);
            let calls = 0, bytes = 0, active = 0, peak = 0, commandCalls = 0;
            m.engine.handle = async (c, name, p) => {
                if (name === "commands.list") {
                    commandCalls++;
                    if (rtt) await Bun.sleep(rtt);
                }
                if (name !== "fs.mentions" && name !== "suggestions.find") return handle(c, name, p);
                const { query } = p as { query: string };
                const result = name === "fs.mentions" ? Array.from({ length: 12 }, (_, i) => (query || "empty") + i + ".ts") : [];
                calls++;
                bytes += Buffer.byteLength(JSON.stringify(p)) + Buffer.byteLength(JSON.stringify(result));
                if (name === "fs.mentions") peak = Math.max(peak, ++active);
                if (rtt) await Bun.sleep(rtt);
                if (name === "fs.mentions") active--;
                return result as never;
            };
            let timing;
            if (side === "Phone") timing = await phoneTrace(m, keys, pause);
            else {
                const profile = join(dir, "profile");
                const browser = Bun.spawn([process.env.CAVVY_TEST_CHROME ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome"), "--headless", "--no-first-run", "--disable-background-networking", "--window-size=1200,800", `--user-data-dir=${profile}`, "--remote-debugging-port=0"], { stdout: "ignore", stderr: "ignore" });
                try {
                    const r = await chromeFixture(browser, profile, m.loginUrl(), { startupMs: 30000, fixtureMs: 30000 });
                    if (r.status !== "ok") throw Error(r.message);
                    timing = JSON.parse(r.message);
                } finally { browser.kill(); await browser.exited; }
            }
            console.log(JSON.stringify({ side, rtt, pause, calls, bytes, peak, commandCalls, ...timing }));
        } finally { await m.stop(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
}

const [dist = "gui/dist", core = ""] = process.argv.slice(2);
const legacy = process.argv.includes("--legacy");
for (const side of ["Phone", "Desktop"] as const) for (const rtt of [0, 300]) for (const pause of [35, 90]) await bench(side, dist, core, rtt, pause);
