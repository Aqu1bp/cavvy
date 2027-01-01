// After bun run gui:build, run bun --no-env-file scripts/search-bench.ts
// Pass --dist <old gui/dist> --core <old core.js> to compare with a previous build.
// Add --steer to time the same stream of thoughts after the result opens.
// Add --approval to time permission updates on an open conversation.
// Timings end at DOM updates and views emitted to Swift, before native drawing.
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { approvalEvent, approvalInWindow } from "./native-search/approval";
import { initProject } from "./native-search/project";
import { compareModels, desktop, history, median } from "./native-search/fixture";
import { inSidebar, medianUpdate, updateTitles } from "./native-search/rows";
import { inPhone, inWindow, thoughtMs } from "./native-search/steering";
import { chromeFixture } from "../test/helpers/chrome";
import { startMachine, startPhone, until } from "../test/helpers/phone-core";

const { values } = parseArgs({ options: { approval: { type: "boolean" }, rows: { type: "boolean" }, steer: { type: "boolean" }, models: { type: "string" }, dist: { type: "string" }, core: { type: "string" }, runs: { type: "string", default: "9" } } });
const runs = Number(values.runs);
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error("Check --runs");
const count = Number(values.models ?? 0);
if (values.models !== undefined && (!Number.isSafeInteger(count) || count < 2)) throw new Error("Use --models 2 or more");
if (count && (values.steer || values.rows || values.approval)) throw new Error("Use --models separately");
if (values.steer && values.approval) throw new Error("Use --approval separately from --steer");
const chrome = [process.env.CAVVY_TEST_CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));
if (!chrome) throw new Error("Set CAVVY_TEST_CHROME to Chrome's executable");

async function mobile(machine: Awaited<ReturnType<typeof startMachine>>) {
    const phone = startPhone(machine);
    try {
        await until(() => phone.views.get("list")?.rows.length === 300 && phone.views.get("list")?.archived === 300);
        let rowMs: number | undefined;
        if (values.rows) {
            phone.tell("open", "outside", "outside", "{}");
            const socket = [...phone.sockets].find(([, w]) => w.watch)![0];
            const row = phone.views.get("list").rows.find((s: any) => s.title === "Audit the homepage 1");
            rowMs = medianUpdate(await updateTitles(row.id, (s) => phone.tell("socket", socket, "message", s), (changed) => {
                const set = phone.views.set;
                phone.views.set = function (key, v) {
                    if (key === "list") changed((title) => v.rows.some((r: any) => r.title === title));
                    return set.call(this, key, v);
                };
                return () => { phone.views.set = set; };
            }));
        }
        phone.tell("open", "find", "find", "{}");
        const rows = [];
        let firstBurstMs = 0;
        let emits = 0, bytes = 0;
        for (const { ws } of phone.sockets.values()) ws.addEventListener("message", (m) => { bytes += Buffer.byteLength(String(m.data)); });
        const set = phone.views.set.bind(phone.views);
        let answer: () => void;
        phone.views.set = (key, view) => {
            if (key === "find") {
                emits++;
                if (view.query === "saffron" && !view.busy && view.hits.length) answer();
            }
            return set(key, view);
        };
        for (let i = 0; i <= runs; i++) {
            emits = bytes = 0;
            const start = performance.now();
            for (const text of ["a", "au", "aut", "auth"]) await phone.run("find", { text });
            const titleBurstMs = performance.now() - start;
            const exactFirst = Number(phone.views.get("find").sessions[0]?.title === "Auth");
            const ready = Promise.withResolvers<void>();
            answer = ready.resolve;
            const t = performance.now();
            await phone.run("find", { text: "saffron" });
            const timer = setTimeout(() => ready.reject(new Error("No message results")), 5000);
            try { await ready.promise; } finally { clearTimeout(timer); }
            const messageMs = performance.now() - t;
            if (!i) firstBurstMs = titleBurstMs;
            else rows.push({ titleBurstMs, exactFirst, messageMs, hits: phone.views.get("find").hits.length, emits, decodedBytes: bytes });
            if (i < runs) await phone.run("find", { text: "" });
        }
        const shown = () => [...phone.sockets.values()].flatMap((s) => [...s.asked.values()]).filter((m) => m === "session.shown").length;
        const before = shown();
        const { id, seg, index, role, machine: on, cwd } = phone.views.get("find").hits[0];
        await phone.run("find.open", { id, seg, index, role, machine: on, cwd, query: "saffron" });
        phone.tell("open", "inside", "inside", JSON.stringify({ id }));
        await until(() => phone.views.get("inside")?.label === "1 of 1");
        const result = { ...median(rows), firstBurstMs, openShown: shown() - before, ...(values.rows && { rowMs }) };
        if (values.approval) {
            phone.tell("open", "session", "session", JSON.stringify({ id }));
            await until(() => phone.views.get("session")?.turns?.length);
            const socket = [...phone.sockets].find(([, w]) => w.opens.includes(id))![0];
            const times: number[] = [], emit = phone.views.set;
            let start = 0, want = "";
            phone.views.set = (key, v) => {
                if (key === "session" && v.card?.id === want) {
                    times.push(performance.now() - start);
                    want = "";
                }
                return emit(key, v);
            };
            for (let i = 0; i <= 10; i++) {
                want = "approve-" + i;
                const event = approvalEvent(id, i);
                start = performance.now();
                phone.tell("socket", socket, "message", event);
                await until(() => !want);
            }
            const card = phone.views.get("session").card;
            if (card.command !== "echo report-10" || !card.lines.some((s: string) => s.includes("$REPORT_KEY"))) throw new Error("Missing permission detail");
            return { ...result, approvalMs: +times.slice(1).sort((a, b) => a - b)[5]!.toFixed(2), cardBytes: Buffer.byteLength(JSON.stringify(card)) };
        }
        if (!values.steer) return result;
        phone.tell("open", "session", "session", JSON.stringify({ id }));
        await phone.run("inside", {});
        const turns = await until(() => phone.views.get("session")?.turns?.length === 100 && phone.views.get("session").turns);
        for (const turn of turns) phone.tell("open", turn, "turn", JSON.stringify({ session: id, turn }));
        const ms = await until(() => phone.storage.stream);
        await until(() => phone.views.get("session")?.held?.length);
        const label = phone.views.get("reply").rows.find((r: any) => r.k === "live")?.label;
        return { ...result, thoughtMs: thoughtMs(JSON.parse(ms)), label };
    } finally {
        phone.end();
    }
}

async function phonePicker(machine: Awaited<ReturnType<typeof startMachine>>) {
    const phone = startPhone(machine);
    try {
        phone.tell("open", "home", "home", "{}");
        phone.tell("open", "box", "box", "{}");
        await phone.run("start.on", { on: "Mac" });
        await until(() => phone.views.get("home")?.git && !phone.views.get("home").asking);
        phone.tell("open", "models", "models", "{}");
        const models = () => phone.views.get("models");
        await until(() => models()?.groups[0]?.models?.length === count);
        await phone.run("models.several", { on: true });
        const pick = () => phone.run("models.pick", { ref: "mock:mock-sonnet" });
        const rows = [];
        for (let i = 0; i <= runs; i++) {
            const t = performance.now();
            await pick();
            if (models().picks.length !== 2) throw new Error("Expected two picks");
            await pick();
            if (models().picks.length !== 1) throw new Error("Expected one pick");
            if (i) rows.push({ pairMs: performance.now() - t });
        }
        return median(rows);
    } finally {
        phone.end();
    }
}

const root = mkdtempSync(join(tmpdir(), "search-bench-"));
try {
    const staticDir = join(root, "dist");
    cpSync(resolve(values.dist ?? "gui/dist"), staticDir, { recursive: true });
    const index = join(staticDir, "index.html");
    await Bun.write(index, (await Bun.file(index).text()).replace("</body>", '<script src="./bench.js"></script></body>'));
    const script = count ? `(${compareModels})(${runs}, ${!values.dist}).then(rows => finish("ok", JSON.stringify({ rows })), e => finish("error", String(e)));
        function finish(status, message) { const el = document.createElement("div"); el.id = "result"; el.dataset.status = status; el.textContent = message; document.body.appendChild(el); }` : `(${desktop})(${runs}, ${values.steer ? inWindow : "undefined"}, ${values.rows ? inSidebar : "undefined"}, undefined, ${values.approval ? approvalInWindow : "undefined"})`;
    await Bun.write(join(staticDir, "bench.js"), script);
    const machine = await startMachine(history, { staticDir, ...(count ? { project: initProject, models: () =>
        Array.from({ length: count }, (_, i) => {
            const name = ["Opus", "Sonnet"][i] ?? "Model " + i;
            return { provider: "mock", id: "mock-" + name.toLowerCase(), name: "Mock " + name };
        }),
    } : {}) });
    try {
        if (values.core) machine.script = await Bun.file(values.core).text();
        if (values.steer) machine.script += inPhone;
        console.log("Phone", await (count ? phonePicker(machine) : mobile(machine)));
        const profile = join(root, "chrome");
        const browser = Bun.spawn([chrome, "--headless", "--no-first-run", "--disable-background-networking", "--window-size=1200,800", `--user-data-dir=${profile}`, "--remote-debugging-port=0"], { stdout: "ignore", stderr: "ignore" });
        try {
            const r = await chromeFixture(browser, profile, machine.loginUrl(), { startupMs: 30000, fixtureMs: 30000 });
            if (r.status !== "ok") throw new Error(r.message);
            const { rows, firstBurstMs, openShown, distinct, calls, times, updates, approvalMs } = JSON.parse(r.message);
            console.log("Desktop", count ? median(rows) : { ...median(rows), firstBurstMs, openShown, distinct, calls, ...(values.approval && { approvalMs }), ...(values.rows && { rowMs: medianUpdate(updates) }), ...(values.steer && { thoughtMs: thoughtMs(times) }) });
        } finally {
            browser.kill();
            await browser.exited;
        }
    } finally {
        await machine.stop();
    }
} finally {
    rmSync(root, { recursive: true, force: true });
}
