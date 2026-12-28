// iphone.sh's helper. The probe it adds goes only into a temporary copy of core.js, never the app's own.
import { join, resolve } from "node:path";
import { medianUpdate, updateTitles } from "./rows";
import { archiveReply } from "./worktree";
import { mcpReply } from "./mcp";
import { pluginsReply } from "./plugins";
import { providerReply } from "./providers";
import { usageReply } from "./usage";
import { reviewReply, savedReview } from "./review";
import { branchReply } from "./branches";
import { publishReply } from "./publish";
import { planPreview } from "./plan";
import { approvalEvent } from "./approval";
import { inPhone, thoughtMs } from "./steering";
import { terminalProbe } from "./terminal";
import { median } from "./fixture";

type Fixture = { port: number; token: string; id: string; cwd: string };
type Row = { word: string; ms: number; toSwiftMs: number; right: boolean; count: number; more?: boolean };

// Runs before core.js: one paired Mac, reached at the test server instead of over iroh.
function pair(fixture: Fixture, draft: string) {
    const g = globalThis as any, { native, boot } = g, ask = native.ask;
    g.startedAt = Date.now();
    g.boot = { ...boot, storage: { "cavvy.github.drafts": draft, "phone.machines": JSON.stringify([{ key: "Mac", name: "Mac", id: fixture.id, platform: "darwin" }]) } };
    const to = JSON.stringify({ port: fixture.port, token: fixture.token });
    const answers: Record<string, [boolean, string]> = { connect: [true, to], lane: [true, to], received: [true, '{"list":0,"window":0}'], machines: [false, '{"message":"no"}'] };
    native.ask = (id: number, op: string, json: string) => {
        const a = answers[op];
        if (a) void Promise.resolve().then(() => g.phone.answer(id, ...a));
        else ask(id, op, json);
    };
}

// Runs after core.js. Times each search from Swift's call into the core through two main-thread callbacks after the result.
function probe(cwd: string, update: typeof updateTitles, approval: typeof approvalEvent, preview: typeof publishReply, branches: typeof branchReply, review: typeof reviewReply, usage: typeof usageReply, provider: typeof providerReply, plugins: typeof pluginsReply, archive: typeof archiveReply, mcp: typeof mcpReply, terminal: typeof terminalProbe, previewPlan: typeof planPreview) {
    const { phone, native } = globalThis as any, { call, answer } = phone, emit = native.emit;
    // This test runs in an isolated VM. Track any attempts to find the
    // Mac sidebar in the phone's document from launch through the first tap.
    const { startedAt } = globalThis as any;
    const startup = { coreMs: Date.now() - startedAt, sidebarChecks: 0, listMs: undefined as number | undefined };
    const query = document.querySelector;
    document.querySelector = <T extends Element>(selector: string) => {
        if (selector === ".win-rail") startup.sidebarChecks++;
        return query.call(document, selector) as T | null;
    };
    let listSocket: number | undefined, listView: string | undefined, changed: ((has: (t: string) => boolean) => void) | undefined;
    const open = native.wsOpen;
    native.wsOpen = (id: number, url: string, protocols: string) => {
        if (url.includes("?first=")) listSocket = id;
        open(id, url, protocols);
    };
    const rows: Row[] = [], waiting = new Map<number, () => void>();
    let ready = false, last = 0, now: { text: string; at: number; busy?: boolean; done?: boolean } | undefined;
    const picker: number[] = [];
    let commitAt: number | undefined, commit: { view: string; commitOpenMs: number; ack: number; edits: number } | undefined;
    // Swift echoes edits locally. Also check that the core sent back each
    // checkpoint in order, including the delete and retype.
    const messages = ["My", "My message", "My messag", "My message"];
    // Load just the latest turn. Even after the five-second delay, keep
    // the older match back until XCTest has seen the local count.
    let findAt: number | undefined, localMs: number | undefined, seenMs: number | undefined;
    let sawLocal!: () => void;
    const observed = new Promise<void>((done) => { sawLocal = done; });
    // After the stream check, opening the work log delivers a request to
    // the session underneath. XCTest checks it after dismissing the sheet.
    let shown: { socket: number; id: string } | undefined, approvalAt: number | undefined;
    let catalog: { view?: string; at?: number; reads: number } | undefined;
    let providers = false, editAt: number | undefined;
    let variables: string | undefined;
    let dashboard: { view: string; cost?: boolean; unallocated?: boolean; at?: number } | undefined;
    let files: { view: string; at: number } | undefined;
    let gitPicker = false;
    let plan: ReturnType<typeof planPreview> | undefined;
    const openView = phone.open;
    phone.open = (view: string, name: string, params: string) => {
        if (name === "page:plugins") catalog = { reads: 0 };
        if (catalog && name === "page:discover") catalog.view = view;
        if (name === "page:cli-env") variables = view;
        if (name === "page:providers" || name === "page:cli-env") providers = true;
        if (name === "usage") dashboard = { view };
        if (name === "gh-files") files = { view, at: Date.now() };
        if (name === "page:git") gitPicker = true;
        openView(view, name, params);
        const target = shown;
        // Rewind normally leaves the chat unchanged. Give the one behind
        // that sheet a plan to read and save when the sheet is dismissed.
        if (name === "page:rewind" && target && JSON.parse(params).id === target.id) {
            const preview = plan = previewPlan(target.id);
            setTimeout(() => phone.socket(target.socket, "message", preview.event()), 0);
        }
        if (name !== "worked" || !target || JSON.parse(params).session !== target.id) return;
        setTimeout(() => {
            const message = approval(target.id, 1);
            approvalAt = Date.now();
            phone.socket(target.socket, "message", message);
        }, 0);
    };
    const branchKeys: number[] = [];
    let project: { at: number; rev?: number; busy?: boolean } | undefined;
    let projectMeasured = false;
    let branchReads = 0;
    // The partial count can mean either a request in flight or a failed
    // one. Record only stages and elapsed time for the tapped search hit.
    // Keep tracing through the first edit. A second lookup could put
    // the partial count back after we already saw a complete answer.
    const trace: string[] = [];
    let inside: string | undefined;
    let tapped: number | undefined, pending: { socket: number; id: number } | undefined;
    const mark = (stage: string) => {
        if (tapped === undefined || trace.length >= 24) return;
        trace.push(stage + "=" + (Date.now() - tapped));
        native.store("jump", trace.join(" "));
    };
    const receive = phone.socket;
    phone.socket = (socket: number, event: string, data: string) => {
        if (pending && socket === pending.socket) {
            if (event === "close") {
                pending = undefined;
                mark("closed");
            } else if (event === "message" && data.includes('"id"')) {
                const message = JSON.parse(data);
                if (message.id === pending.id) {
                    pending = undefined;
                    mark(message.error ? "error" : "reply");
                }
            }
        }
        return receive(socket, event, data);
    };
    // testReturnedDraft removes one message. Keep this fixture on its own socket.
    let queued: { socket: number; id: string } | undefined;
    const queue = (target: { socket: number; id: string }, show: boolean) => {
        const patch = { queued: show ? ["Keep the notes"] : [], queueIds: show ? [73] : [], queuedModes: show ? ["held"] : [] };
        const event = { type: "session.ops", sessionId: target.id, seq: show ? 20001 : 20002, ops: [{ op: "state", patch }] };
        phone.socket(target.socket, "message", JSON.stringify({ event }));
    };
    const shell = terminal();
    const send = native.wsSend;
    native.wsSend = (socket: number, json: string) => {
        if (queued && json.includes('"session.dequeue"')) {
            const target = queued;
            const { id, params } = JSON.parse(json);
            const removed = target.id === params.id && params.queueId === 73 && !params.edit;
            return void setTimeout(() => {
                if (removed) queue(target, false);
                phone.socket(socket, "message", JSON.stringify({ id, result: { removed } }));
            }, 0);
        }
        if (shell(json, (data) => phone.socket(socket, "message", data))) return;
        const list = branches(json, gitPicker);
        if (list && json.includes('"git.branches"')) branchReads++;
        const listing = catalog && plugins(json);
        if (listing && catalog) catalog.reads++;
        const answer = plan?.reply(json) ?? listing ?? list ?? mcp(json) ?? archive(json) ?? preview(json) ?? review(json) ?? usage(json) ?? (providers ? provider(json) : undefined);
        if (answer) return void setTimeout(() => phone.socket(socket, "message", answer), 0);
        if (json.includes('"session.open"') || json.includes('"session.find"')) {
            const call = JSON.parse(json);
            if (call.method === "session.open") {
                shown = { socket, id: call.params.id };
                call.params.last = 1;
                return send(socket, JSON.stringify(call));
            }
            if (tapped !== undefined && call.method === "session.find" && call.params.query === "saffron") {
                pending = { socket, id: call.id };
                mark("sent");
            }
            if (call.method === "session.find" && call.params.query === "on") return void setTimeout(() => void observed.then(() => send(socket, json)), 5000);
        }
        send(socket, json);
    };
    // Older cores answer a call. Newer ones update the open menu.
    let queries = 0, final: { id: number; at: number; rev?: number } | undefined;
    const option = (items: any[]) => {
        if (!final || !items.some((x) => x.name === "team guide.md")) return;
        native.store("mention", JSON.stringify({ queries, fileMs: Date.now() - final.at }));
        final = undefined;
    };
    const done = native.done;
    native.done = (id: number, ok: boolean, json: string) => {
        if (ok && id === final?.id && final.rev === undefined) option(JSON.parse(json));
        done(id, ok, json);
    };
    let draftReturned = false;
    phone.call = (id: number, name: string, json: string) => {
        if (name === "typed" && shown && !queued) {
            const p = JSON.parse(json);
            if (draftReturned && p.id === shown.id && p.text === "27182") {
                const target = queued = shown;
                setTimeout(() => queue(target, true), 0);
            }
            if (!draftReturned && p.id === shown.id && p.text === "31415") {
                draftReturned = true;
                const target = shown;
                const result = call(id, name, json);
                const event = { type: "draft", sessionId: target.id, text: "Recovered note", after: true };
                setTimeout(() => phone.socket(target.socket, "message", JSON.stringify({ event })), 0);
                return result;
            }
        }
        // Picking is synchronous, including the views the core passes to Swift.
        if (name === "complete" || name.startsWith("complete:")) {
            const p = JSON.parse(json);
            queries++;
            if (p.text === "@guide" && p.cursor === 6) final = { id, rev: p.rev, at: Date.now() };
        }
        if (name === "search.ask" || name.startsWith("search.ask:")) {
            const p = JSON.parse(json);
            if (p.query === "team guide" && !projectMeasured && !project) project = { at: Date.now(), rev: p.rev };
        }
        if (name === "usage.metric" && dashboard && JSON.parse(json).metric === "tokens") dashboard.at = Date.now();
        if (catalog && (name === "discover.find" || name.startsWith("discover.find:")) && JSON.parse(json).text === "needle") catalog.at = Date.now();
        if (name === "env.name" || name.startsWith("env.name:")) editAt = Date.now();
        if (name === "git.q" || name.startsWith("git.q:")) {
            const at = Date.now();
            const result = call(id, name, json);
            branchKeys.push(Date.now() - at);
            if (JSON.parse(json).text === "work-99") native.store("branches", JSON.stringify({ branchKeys, branchReads }));
            return result;
        }
        if (name === "models.pick") {
            const at = Date.now();
            const result = call(id, name, json);
            picker.push(Date.now() - at);
            native.store("picker", JSON.stringify(picker));
            // After the last timed tap, supply the same small PDF used in
            // the Mac test through the normal file picker action.
            if (picker.length === 7) call(0, "attach", JSON.stringify({ name: "brief.pdf", type: "application/pdf", data: "JVBERi0xLjQKJSVFT0Y=" }));
            return result;
        }
        if (name === "find.open") native.store("startup", JSON.stringify(startup));
        if (name === "changes.ask") commitAt = Date.now();
        if (name === "inside") {
            const text = JSON.parse(json || "{}").text;
            if (text !== "saffron") tapped = undefined;
            if (text === "on") findAt = Date.now();
            if (text === "on " && findAt !== undefined) {
                seenMs = Date.now() - findAt;
                sawLocal();
            }
        }
        if (name === "find.open") {
            trace.length = 0;
            inside = undefined;
            tapped = Date.now();
            mark("tapped");
        }
        if (name === "find") now = { text: JSON.parse(json).text.trim(), at: Date.now() };
        return call(id, name, json);
    };
    phone.answer = (id: number, ok: boolean, json: string) => {
        const done = waiting.get(id);
        if (!done) return answer(id, ok, json);
        waiting.delete(id);
        done();
    };
    // An invalid URL takes a turn on the main thread without opening anything. This does not measure the final paint.
    const turn = (done: () => void) => { waiting.set(--last, done); native.ask(last, "open", '{"url":"http://["}'); };
    native.emit = (view: string, json: string) => {
        if (view === listView) changed?.((t) => json.includes(t));
        emit(view, json);
        if (tapped !== undefined && (view === inside || json.includes('"text":"saffron"'))) {
            const v = JSON.parse(json);
            if (v.on && v.text === "saffron") {
                if (inside && view !== inside) mark("another");
                inside = view;
                mark(v.busy ? "looking" : v.label === "1 of 1" ? "complete" : "incomplete");
                // A main-thread round trip after emit. The UI test separately
                // checks what the screen actually says.
                if (v.label === "1 of 1") turn(() => mark("main"));
            } else if (view === inside) mark("left");
        }
        if (catalog && view === catalog.view && catalog.at) {
            const page = JSON.parse(json);
            if (page.search?.text === "needle" && page.sections?.length === 1 && page.sections[0].rows.length === 1 && page.sections[0].rows[0].label === "Item 199") {
                native.store("plugins", JSON.stringify({ findMs: Date.now() - catalog.at, reads: catalog.reads }));
                catalog.at = undefined;
            }
        }
        if (view === variables && editAt && json.includes("Letters, digits and _ only") && JSON.parse(json).buttons?.[0]?.off) {
            native.store("provider", JSON.stringify({ editMs: Date.now() - editAt }));
            editAt = undefined;
        }
        if (dashboard && view === dashboard.view) {
            const d = JSON.parse(json);
            if (d.total === "$12.50") {
                dashboard.cost = true;
                dashboard.unallocated = d.types?.some((t: any) => t.name === "Unallocated" && t.value === "$2.50");
            }
            if (dashboard.cost && dashboard.at && d.total === "700 tokens" && d.types?.length === 4) {
                native.store("usage", JSON.stringify({ switchMs: Date.now() - dashboard.at, unallocated: dashboard.unallocated }));
                dashboard = undefined;
            }
        }
        if (files && view === files.view) {
            const group = JSON.parse(json).files;
            if (group?.length === 100 && group.every((f: any) => f.comments === 1)) {
                native.store("review", JSON.stringify({ reviewMs: Date.now() - files.at }));
                files = undefined;
            }
        }
        if (project && (json.includes('"query":"team guide"') || json.includes('"action":"search.ask:'))) {
            const v = JSON.parse(json);
            // Older cores may echo the new query with the previous matches just before switching to busy.
            if (v.busy) project.busy = true;
            const answered = project.rev === undefined ? project.busy && !v.busy : v.rev === project.rev;
            if (answered && v.matches === 1 && v.files?.[0]?.path === "team guide.md") {
                native.store("project", JSON.stringify({ projectMs: Date.now() - project.at }));
                project = undefined;
                projectMeasured = true;
            }
        }
        if (approvalAt !== undefined && json.includes('"approve-1"') && JSON.parse(json).card?.id === "approve-1") {
            native.store("approval", JSON.stringify({ approvalMs: Date.now() - approvalAt }));
            approvalAt = undefined;
            // Once the first card is on its way, another request arrives.
            // The pending list includes a fresh copy of the original.
            const target = shown!;
            turn(() => {
                const first = JSON.parse(approval(target.id, 1));
                const second = JSON.parse(approval(target.id, 2));
                second.event.ops[0].patch.interactions.unshift(first.event.ops[0].patch.interactions[0]);
                phone.socket(target.socket, "message", JSON.stringify(second));
            });
        }
        if (commitAt !== undefined && json.includes('"What changed"')) {
            const page = JSON.parse(json);
            if (page.title === "Commit" && !page.loading && page.sections?.some((s: any) => s.rows?.some((r: any) => r.k === "row" && r.on))) {
                commit = { view, commitOpenMs: Date.now() - commitAt, ack: 0, edits: 0 };
                native.store("commit", JSON.stringify({ commitOpenMs: commit.commitOpenMs, edits: 0 }));
                commitAt = undefined;
            }
        } else if (commit && view === commit.view && commit.edits < messages.length) {
            const field = JSON.parse(json).sections?.flatMap((s: any) => s.rows).find((r: any) => r.id === "message");
            if (field?.ack > commit.ack && field.value === messages[commit.edits]) {
                commit.ack = field.ack;
                commit.edits++;
                native.store("commit", JSON.stringify({ commitOpenMs: commit.commitOpenMs, edits: commit.edits }));
            }
        }
        if (findAt !== undefined && json.includes('"label"')) {
            const v = JSON.parse(json);
            if (v.text === "on" || v.text === "on ") {
                if (v.label === "3 of 3+") localMs ??= Date.now() - findAt;
                if (v.label === "4 of 4") {
                    native.store("conversation", JSON.stringify({ localMs, seenMs, fullMs: Date.now() - findAt }));
                    findAt = undefined;
                }
            }
        }
        if (final?.rev !== undefined && json.includes('"picks"')) {
            const menu = JSON.parse(json);
            if (menu.rev === final.rev) option(menu.picks);
        }
        if (!ready) {
            const v = JSON.parse(json);
            if (v?.rows?.length && typeof v.archived === "number") startup.listMs ??= Date.now() - startedAt;
            ready = v?.rows?.length === 300 && v.archived === 300 && !v.early && listSocket !== undefined;
            if (ready) {
                listView = view;
                const row = v.rows.find((r: any) => r.title === "Audit the homepage 1");
                // A title update must keep the project where the review draft was saved.
                if (row) setTimeout(() => void update(row.id, (s) => phone.socket(listSocket, "message", s), (cb) => {
                    changed = cb;
                    return () => { changed = undefined; };
                }, cwd).then((ms) => native.store("rows", JSON.stringify(ms))), 0);
            }
        }
        if (!ready || !now || !json.startsWith('{"query":')) return;
        // Engine.emit has parsed and handed off the view. This includes the
        // typing delay and server trip, but excludes the two callbacks below.
        const toSwiftMs = Date.now() - now.at;
        const v = JSON.parse(json), search = now, word = v.query.toLowerCase();
        if (v.query !== search.text) return;
        if (now.done) {
            if (word === "saffron" && !v.busy && v.hits.length === 40) {
                rows.push({ word: "expanded", ms: 0, toSwiftMs: 0, right: true, count: 40 });
                native.store("bench", JSON.stringify(rows));
            }
            return;
        }
        search.busy ||= v.busy;
        const titles = word === "auth" && v.sessions.length;
        // An earlier word's results can still be up until this one's search has started.
        if (!titles && !(word === "saffron" && v.hits.length && search.busy && !v.busy)) return;
        search.done = true;
        const right = titles ? v.sessions[0].title === "Auth" : v.hits.every((h: any) => /^Found saffron on page \d+\.$/.test(h.text) && h.text.slice(...h.match) === "saffron");
        const count = titles ? v.sessions.length : v.hits.length;
        turn(() => turn(() => {
            rows.push({ word, ms: Date.now() - search.at, toSwiftMs, right, count, more: !!v.more });
            native.store("bench", JSON.stringify(rows));
        }));
    };
}

export async function core(checkout: string, out: string, fixture: Fixture) {
    const { buildCore } = await import(join(resolve(checkout), "mobile/core/build.ts"));
    const { path } = await buildCore({ outdir: out });
    await buildCore({ outdir: out, entry: join(resolve(checkout), "mobile/core/src/paint.ts"), name: "paint.js" });
    await Bun.write(path, `(${pair})(${JSON.stringify(fixture)}, ${JSON.stringify(savedReview("Mac", fixture.cwd))});\n${await Bun.file(path).text()}\n;(${probe})(${JSON.stringify(fixture.cwd)}, ${updateTitles}, ${approvalEvent}, ${publishReply}, ${branchReply}, ${reviewReply}, ${usageReply}, ${providerReply}, ${pluginsReply}, ${archiveReply}, ${mcpReply}, ${terminalProbe}, ${planPreview});${inPhone}`);
    return path;
}

/** Prefer the device in the app build guide. Some runtimes support only a different iPhone. */
function device(sdk: string, runtimes: any[]) {
    const n = (v: string) => { const [a = 0, b = 0] = v.split(".").map(Number); return a * 100 + b; };
    const available = runtimes.filter((r) => r.isAvailable && r.platform === "iOS" && n(r.version) <= n(sdk)).sort((a, b) => n(b.version) - n(a.version));
    for (const name of ["iPhone 18 Pro", "iPhone 17 Pro"]) {
        for (const r of available) {
            const type = r.supportedDeviceTypes.find((d: any) => d.name === name);
            if (type) return `${type.identifier} ${r.identifier}`;
        }
    }
    throw new Error(`No iPhone 18 Pro or 17 Pro Simulator for iOS ${sdk}`);
}

// Only synthetic counts and flags, even if XCTest stops before the report.
async function status(path: string) {
    const rows: Row[] = await Bun.file(path).json();
    const last = rows.findLast((r) => r.word === "saffron");
    console.log("iPhone message results", { initial: last?.count, more: last?.more, expanded: rows.some((r) => r.word === "expanded") });
}

async function report(dir: string) {
    let wrong = false;
    for (const side of ["before", "after"]) {
        const plugins = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-plugins.json`)).json()));
        if (plugins.some((s) => !Number.isFinite(s.findMs) || s.reads !== 1)) throw new Error("Plugin search missing or repeated listing");
        console.log("iPhone", side, "plugin search", plugins);
        const providers = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-provider.json`)).json()));
        if (providers.some((s) => !Number.isFinite(s.editMs))) throw new Error("Missing variable edit");
        console.log("iPhone", side, "variable edit", providers);
        const usage = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-usage.json`)).json()));
        if (usage.some((s) => !Number.isFinite(s.switchMs) || (side === "after" && !s.unallocated))) throw new Error("Wrong usage breakdown");
        console.log("iPhone", side, "usage", usage);
        const reviews = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-review.json`)).json()));
        if (reviews.some((s) => !Number.isFinite(s.reviewMs))) throw new Error("Missing review files or wrong comment counts");
        console.log("iPhone", side, "review files", reviews);
        const searches = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-project.json`)).json()));
        if (searches.some((s) => !Number.isFinite(s.projectMs))) throw new Error("Missing project search");
        console.log("iPhone", side, "project search", searches);
        const branches = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-branches.json`)).json()));
        if (branches.some((b) => b.branchReads !== 1 || !b.branchKeys.length)) throw new Error("Expected one branch list per picker");
        console.log("iPhone", side, "branch keys", branches);
        const files = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-mention.json`)).json()));
        console.log("iPhone", side, "file suggestion", files);
        const picks: number[][] = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-picker.json`)).json()));
        if (picks.some((times) => times.length < 7)) throw new Error(`${side}: missing model selections`);
        // Omit the first tap and the extra check after reopening the menu.
        const times = picks.flatMap((r) => r.slice(1, 7));
        console.log("iPhone", side, "model selection", { ...median(times.map((pickMs) => ({ pickMs }))), runs: times.length });
        const rounds: Row[][] = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}.json`)).json()));
        const load = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-startup.json`)).json()));
        if (load.some((r) => !Number.isFinite(r.listMs))) throw new Error("Missing startup measurement");
        if (side === "after" && load.some((r) => r.sidebarChecks)) throw new Error("The phone looked for a desktop sidebar");
        console.log("iPhone", side, "startup", load);
        const drafts = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-commit.json`)).json()));
        if (drafts.some((r) => !Number.isFinite(r.commitOpenMs))) throw new Error("Missing Commit measurement");
        if (drafts.some((r) => r.edits !== 4)) throw new Error("Missing Commit edit acknowledgement");
        console.log("iPhone", side, "Commit", drafts);
        const updates = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-rows.json`)).json()));
        console.log("iPhone", side, "session title update ms", updates.map(medianUpdate));
        const find = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-conversation.json`)).json()));
        if (find.some((f) => !(0 <= f.localMs && f.localMs <= f.seenMs && f.seenMs <= f.fullMs && f.fullMs >= 5000))) throw new Error("Expected local matches before the delayed answer");
        console.log("iPhone", side, "Find with 5s delay", find);
        const approvals = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-approval.json`)).json()));
        if (approvals.some((a) => !Number.isFinite(a.approvalMs))) throw new Error("Missing permission");
        console.log("iPhone", side, "permission", approvals);
        const thoughts = await Promise.all([1, 2].map((n) => Bun.file(join(dir, `${side}-${n}-stream.json`)).json()));
        console.log("iPhone", side, "100 turns, mean ms per thought", thoughts.map(thoughtMs));
        if (side === "after" && rounds.some((r) => !r.some((x) => x.word === "expanded"))) throw new Error("The phone did not show all 40 hits");
        for (const word of ["auth", "saffron"]) {
            // Each launch's first search is apart: it's the one that loads.
            const by = rounds.map((r) => r.filter((x) => x.word === word)), rows = by.flatMap((r) => r.slice(1));
            if (by.some((r) => r.length < 4)) throw new Error(`${side}: too few "${word}" searches were timed`);
            if (side === "after" && word === "saffron" && by.flat().some((r) => r.count !== 30 || !r.more)) throw new Error("Expected 30 messages with the option to search for more");
            const ms = rows.map((r) => r.ms), right = by.flat().every((r) => r.right);
            const times = median(rows.map((r) => ({ ms: r.ms, toSwift: r.toSwiftMs, afterEmit: r.ms - r.toSwiftMs })));
            console.log("iPhone", side, word, {
                medianMs: times.ms, minMs: Math.min(...ms), maxMs: Math.max(...ms), firstMs: by.map((r) => r[0]!.ms),
                medianToSwiftMs: times.toSwift, medianAfterEmitMs: times.afterEmit,
                runs: ms.length, results: rows[0]!.count, right,
            });
            if (side === "after" && !right) wrong = true;
        }
    }
    if (wrong) throw new Error("The candidate's search results are wrong");
}

if (import.meta.main) {
    const [mode, a, b] = process.argv.slice(2) as [string, string, string];
    if (mode === "core") await core(a, b, await Bun.file(process.env.CAVVY_SEARCH_FIXTURE!).json());
    else if (mode === "device") console.log(device(a, (await Bun.stdin.json()).runtimes));
    else if (mode === "status") await status(a);
    else if (mode === "report") await report(a);
    else throw new Error("core, device, status or report");
}
