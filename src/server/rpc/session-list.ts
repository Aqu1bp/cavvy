import { Engine, type EngineClient } from "../engine";
import { PERMISSION_MODES } from "../../permissions/modes";
import { updateStore, readStore, STORE_FLAGS, storeFile } from "../gui-store";
import { num, str, optStr, isDir, text, within, optText, oneOf, fields, isInt, flag } from "./args";
import { trashOnServers } from "../far-search";
import { RpcError } from "../../util/rpc-error";
import { basename } from "path";
import { checkStart } from "../../git/worktrees";
import { redact, redactPrefix } from "../../util/redact";
import { projectFor } from "../new-session";
import { cleanTitle } from "../runtime";
import { checkId, listTrash, restoreSession } from "../session-delete";
import { warmSearch } from "../search";
import type { SessionSnapshot, Methods, SessionListMethods } from "../protocol";
import { notePlay } from "../auto-settle";
import { forget } from "../snooze";
import { thumbOf } from "../tool-images";
import type { HandlersFor, Params } from "./handler";

/** How long opening a session waits for its model to be set up, so the snapshot has it (a slow provider's comes after). */
const OPEN_MODEL_WAIT_MS = 2_000;

async function open(engine: Engine, client: EngineClient, p: Params<"session.open">): Promise<Methods["session.open"]["result"]> {
    const id = str(p.id, "id");
    while (engine.closing.has(id)) await engine.afterClosing(id);
    const read = engine.runtimes.get(id);
    if (read?.ws.absent && isDir(read.ws.cwd)) {
        engine.checkTrust(read.ws.cwd);
        client.subs.delete(id);
        engine.folderBack(read);
        while (engine.closing.has(id)) await engine.afterClosing(id);
    }
    const loaded = engine.runtimes.has(id);
    const putting = loaded ? undefined : engine.archive.putBackWorktree(id);
    const back = putting && (await putting);
    const rt = engine.openSession(id, true);
    if (back) {
        // Its own again (#395's records): the worktree made again is a new entry of Git's.
        if (back.at !== undefined && rt.session.made.some((m) => m.path === back.path)) {
            rt.session.addMade(back.path, back.at);
            void rt.claimMade();
        }
        updateStore((s) => {
            if (s.unusedRemoved) delete s.unusedRemoved[id];
        });
    }
    // What's waiting to go out goes to the windows that have it open now, before this one is among them: one
    // back after a drop (since) is sent it in what it missed (resume), and would have it twice otherwise.
    if (loaded) rt.flush();
    engine.watch(client, rt.id);
    if (!loaded) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([rt.ready.catch(() => undefined), new Promise((r) => (timer = setTimeout(r, OPEN_MODEL_WAIT_MS)))]);
        clearTimeout(timer);
        // Opened to be read, and its folder came back meanwhile: another window had it opened again.
        if (rt.ws.absent && engine.runtimes.get(id) !== rt) return await open(engine, client, p);
    }
    // Shown before it was open (a window says what it shows as it goes to it): seen now, for every window.
    if (engine.flags.seenOn(rt.id)) engine.flags.noteSeen(rt);
    // Search can open a session beyond the sidebar list window. A side chat isn't listed.
    if (!rt.side) client.send(engine.numbered({ type: "sessions.upsert", session: engine.summaryOf(rt) }));
    // Open in this window before its connection dropped: only what it missed, when that's all still here.
    const since = fields(p.since);
    const resumed = loaded && since && typeof since.epoch === "string" && typeof since.seq === "number" ? rt.outgoing.resume(since.epoch, since.seq) : undefined;
    // A refused first prompt kept for it goes back in its composer, in a window that wasn't sent it yet.
    const kept = engine.tasks.taskDraftFor(rt, client, Boolean(resumed));
    if (kept !== undefined) client.send({ type: "draft", sessionId: rt.id, text: kept });
    if (resumed) return resumed;
    // Its earlier turns waited for only when what's asked for reaches them (a first open builds them after).
    const last = typeof p.last === "number" && Number.isInteger(p.last) && p.last >= 0 ? p.last : undefined;
    const budget = typeof p.budget === "number" && p.budget > 0 ? p.budget : undefined;
    try {
        return await rt.transcript.snapshotSoon(last, budget, p.fold === true);
    } catch (e) {
        // A turn of its store turned out damaged as it was sent (TurnStore.get): when no other window has it,
        // it's let go of and opened again, built from its logs (its store isn't read or indexed again).
        // Not one at work (letting it go would stop that), nor as the server stops: the error, as before.
        const idle = rt.idle && !rt.scheduled && !rt.watching && !engine.stopping;
        if (!rt.transcript.storeDamaged || !idle || engine.runtimes.get(id) !== rt || [...engine.clients].some((c) => c !== client && c.subs.has(id))) throw e;
        client.subs.delete(id);
        await engine.unload(rt);
        if (engine.stopping) throw e;
        const again = engine.openSession(id, true);
        engine.watch(client, again.id);
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([again.ready.catch(() => undefined), new Promise((r) => (timer = setTimeout(r, OPEN_MODEL_WAIT_MS)))]);
        clearTimeout(timer);
        return await again.transcript.snapshotSoon(last, budget, p.fold === true);
    }
}

export const sessionList = {
    async "sessions.list"(engine, client, p) {
        // The timer held back by a laptop's sleep: what's due wakes before it's listed.
        if (engine.flags.alarm.due()) engine.flags.sweep();
        return engine.listSessions(num(p.limit, 200), p.archived === true);
    },
    async "sessions.lists"(engine, client, p) {
        if (engine.flags.alarm.due()) engine.flags.sweep();
        const seq = engine.listSeq;
        return { sessions: engine.listSessions(num(p.limit, 200), false), archived: engine.listSessions(num(p.limit, 200), true), seq };
    },
    async "sessions.trash"(engine, client, p) {
        // `servers`: what was deleted on the servers this machine is connected to instead (the user's own
        // computer, for its windows). Asked apart, so a slow server doesn't hold this machine's own list.
        if (p.servers === true) return engine.o.away || client.machine ? { rows: [], silent: [] } : await trashOnServers(engine.machines.serverLinks?.connectedServers() ?? new Map());
        return listTrash().map((s) => ({ ...s, title: redact(s.title), ...(s.cwd ? { projectName: basename(s.cwd) || s.cwd } : {}) }));
    },
    async "sessions.searchWarm"(engine, client, p) {
        // Not waited for: the first search finds what's been read by then, and reads the rest itself.
        engine.searchWarming ??= warmSearch().catch(() => 0).finally(() => (engine.searchWarming = undefined));
        // And the servers it searches too (far-search.ts), so their first search isn't a cold one.
        if (!engine.o.away && !client.machine) for (const w of engine.machines.serverLinks?.connectedServers().values() ?? []) void w.ask("sessions.searchWarm", {}).catch(() => undefined);
        return null;
    },
    async "sessions.search"(engine, client, p) {
        // Awaited: it can reject before its first await (see providers.setKey below).
        return await engine.searchSessions(client, str(p.query, "query"), num(p.limit, 50), typeof p.archived === "boolean" ? p.archived : undefined, p.rest === true, typeof p.others === "string" && p.others ? p.others.slice(0, 100) : undefined, p.alone === true);
    },
    async "session.create"(engine, client, p) {
        const opts = { model: optStr(p.model), mode: oneOf(p.mode, PERMISSION_MODES) ? p.mode : undefined };
        const worktree = fields(p.worktree);
        if (p.worktree !== undefined && !worktree) throw new RpcError("worktree must be an object", "invalid");
        // Redacted before it's cut: a key across the cut can't leave a piece of itself in the name.
        const about = typeof worktree?.about === "string" ? redactPrefix(worktree.about, 20_000) : "";
        const cwd = str(p.cwd, "cwd");
        const project = worktree ? undefined : await projectFor(cwd, optStr(p.project));
        const rt = worktree ? await engine.createInOwnWorktree(cwd, about, opts, checkStart(worktree.from)) : await engine.createSession(cwd, { ...opts, ...(project ? { from: project, onBranch: true } : {}) });
        engine.watch(client, rt.id);
        return rt.snapshot() satisfies SessionSnapshot;
    },
    "session.open": open,
    async "session.turns"(engine, client, p) {
        const rt = engine.runtimes.get(str(p.id, "id"));
        // Only a session this window has open: its ops come to it, so what it's sent stays right.
        if (!rt || !client.subs.has(rt.id)) throw new RpcError("The session isn't open.", "not_open");
        const at = fields(p.through);
        const through = isInt(at?.seg) && isInt(at.index) ? { seg: at.seg, index: at.index } : undefined;
        // The turns asked for are earlier ones: there, once a first open has built them (Transcript.turnsBuilt); one
        // opened from its store reads as many as the page needs (Transcript.turnsBefore).
        await rt.transcript.turnsBuilt();
        const page = rt.transcript.turnsBefore(str(p.before, "before"), { count: isInt(p.count) ? p.count : undefined, through, all: p.all === true, fold: p.fold === true, upTo: typeof p.upTo === "number" && p.upTo > 0 ? Math.min(Math.floor(p.upTo), 1000) : undefined, after: typeof p.after === "string" ? p.after : undefined });
        if (!page) throw new RpcError("Those turns were replaced.", "gone");
        return page;
    },
    async "session.find"(engine, client, p) {
        const rt = engine.runtimes.get(str(p.id, "id"));
        if (!rt || !client.subs.has(rt.id)) throw new RpcError("The session isn't open.", "not_open");
        const also = Array.isArray(p.turns) ? p.turns.filter((x: unknown): x is string => typeof x === "string").slice(0, 10_000) : undefined;
        const g = fields(p.gap);
        const gap = typeof g?.after === "string" && typeof g.before === "string" ? { after: g.after, before: g.before } : undefined;
        await rt.transcript.allTurns();
        return { matches: await rt.transcript.find(str(p.query, "query"), typeof p.before === "string" ? p.before : undefined, also, gap) };
    },
    async "session.agentList"(engine, client, p) {
        const rt = engine.runtimes.get(str(p.id, "id"));
        if (!rt || !client.subs.has(rt.id)) throw new RpcError("The session isn't open.", "not_open");
        await rt.transcript.allTurns();
        return rt.transcript.agentList();
    },
    async "session.agent"(engine, client, p) {
        const rt = engine.runtimes.get(str(p.id, "id"));
        if (!rt || !client.subs.has(rt.id)) throw new RpcError("The session isn't open.", "not_open");
        await rt.transcript.allTurns();
        return rt.transcript.agentWhole(str(p.agentId, "agentId"));
    },
    async "cliSessions.list"(engine, client, p) {
        return engine.cliHistory.cliSessionsList(str(p.cwd, "cwd"));
    },
    async "cliSessions.import"(engine, client, p) {
        const rt = await engine.cliHistory.importCliSession(str(p.cwd, "cwd"), p.source, p.id);
        engine.watch(client, rt.id);
        return rt.snapshot() satisfies SessionSnapshot;
    },
    async "session.close"(engine, client, p) {
        const id = str(p.id, "id");
        client.subs.delete(id);
        engine.runtimes.get(id)?.browser.unwatch(client);
        engine.runtimes.get(id)?.simulator.unwatch(client);
        // Closed by a window: not kept for its side chat.
        engine.keptSince.delete(id);
        engine.unloadIfUnused(id);
        return null;
    },
    async "session.sideChat"(engine, client, p) {
        const rt = await engine.sideChats.openSideChat(engine.runtime(p.id), typeof p.text === "string" ? p.text : undefined);
        return { id: rt.id };
    },
    async "session.closeSideChat"(engine, client, p) {
        const parent = engine.runtimes.get(str(p.id, "id"));
        if (parent) engine.sideChats.closeSideChat(parent);
        return null;
    },
    async "session.reopenSideChat"(engine, client, p) {
        return { id: engine.sideChats.reopenSideChat(engine.runtime(p.id)) };
    },
    async "session.shown"(engine, client, p) {
        client.shown = typeof p.id === "string" ? p.id : null;
        client.reading = new Set(Array.isArray(p.reading) ? p.reading.filter((x): x is string => typeof x === "string").slice(0, 4) : client.shown ? [client.shown] : []);
        // Opened: it no longer says it woke.
        if (client.shown && readStore().woke?.includes(client.shown)) {
            const id = client.shown;
            updateStore((s) => forget(s, id));
            engine.flags.upsertRow(id);
        }
        const rt = client.shown ? engine.runtimes.get(client.shown) : undefined;
        for (const id of client.reading) {
            const read = engine.runtimes.get(id);
            if (read) engine.flags.noteSeen(read);
        }
        rt?.flush();
        // On screen, it's likely to be sent to: its folder's first snapshot taken now, not as the prompt waits.
        rt?.warmSnapshots();
        return null;
    },
    async "session.rename"(engine, client, p) {
        const id = str(p.id, "id");
        const title = cleanTitle(str(p.title, "title"));
        while (engine.closing.has(id)) await engine.afterClosing(id);
        const rt = engine.runtimes.get(id);
        if (rt) rt.rename(title);
        else if (title) {
            // From the sidebar, one that isn't open: just the title line, without opening it.
            const session = engine.loadSession(id);
            try {
                session.setTitle(title);
            } finally {
                session.release();
            }
            const summary = engine.listSessions(1000).find((s) => s.id === id) ?? engine.listSessions(1000, true).find((s) => s.id === id);
            if (summary) engine.broadcast({ type: "sessions.upsert", session: summary });
        }
        return null;
    },
    async "session.turn"(engine, client, p) {
        const rt = engine.runtimes.get(str(p.id, "id"));
        if (!rt || !client.subs.has(rt.id)) throw new RpcError("The session isn't open.", "not_open");
        return rt.transcript.turnWhole(str(p.turnId, "turnId"));
    },
    async "session.block"(engine, client, p) {
        const rt = engine.runtimes.get(str(p.id, "id"));
        if (!rt || !client.subs.has(rt.id)) throw new RpcError("The session isn't open.", "not_open");
        return rt.transcript.blockWhole(str(p.turnId, "turnId"), str(p.blockId, "blockId"));
    },
    async "session.toolOutput"(engine, client, p) {
        return { output: engine.runtime(p.id, true).transcript.toolOutput(str(p.toolId, "toolId")) };
    },
    async "session.promptImages"(engine, client, p) {
        const images = engine.runtime(p.id, true).transcript.promptImages(num(p.seg, -1), num(p.index, -1));
        return { images: p.thumb === true ? await Promise.all(images.map(thumbOf)) : images };
    },
    async "session.toolImage"(engine, client, p) {
        const image = engine.runtime(p.id, true).transcript.toolImage(text(p.key, "key", 40));
        return p.thumb === true ? await thumbOf(image) : image;
    },
    async "session.pin"(engine, client, p) {
        engine.flags.setFlag(str(p.id, "id"), "pinned", flag(p.pinned, "pinned"));
        return null;
    },
    async "session.settle"(engine, client, p) {
        engine.flags.setFlag(str(p.id, "id"), "settled", flag(p.settled, "settled"));
        return null;
    },
    async "session.archive"(engine, client, p) {
        const id = str(p.id, "id");
        const on = flag(p.archived, "archived");
        if (!on && engine.removing.size) {
            const { cwd } = engine.archive.sessionWhere(id);
            if ([...engine.removing].some((dir) => within(dir)(cwd))) throw new RpcError("This session's worktree is being removed. Wait for removal to finish before restoring it.", "busy");
        }
        if (on && p.removeWorktree === true) return await engine.archive.archiveAndRemove(client, id, optText(p.deleteIgnored, "deleteIgnored", 128), p.unused === true);
        engine.flags.setFlag(id, "archived", on);
        return null;
    },
    async "session.snooze"(engine, client, p) {
        engine.flags.snooze(checkId(p.id), p.until);
        return null;
    },
    async "session.regenerateTitle"(engine, client, p) {
        return { title: await engine.regenerateTitle(checkId(p.id)) };
    },
    async "session.neverSettle"(engine, client, p) {
        engine.flags.neverSettle(checkId(p.id), flag(p.on, "on"));
        return null;
    },
    async "session.archiveOffer"(engine, client, p) {
        return await engine.archive.archiveOffer(client, text(p.id, "id", 200));
    },
    async "session.delete"(engine, client, p) {
        return (await engine.deleteSession(checkId(p.id))) ? null : { unsaved: true };
    },
    async "session.restore"(engine, client, p) {
        const id = checkId(p.id);
        while (engine.closing.has(id)) await engine.afterClosing(id);
        const flags = restoreSession(id, engine.removing.size ? (cwd) => {
            if (!cwd || [...engine.removing].some((dir) => within(dir)(cwd))) throw new RpcError("This session's worktree is being removed. Wait for removal to finish before restoring it.", "busy");
        } : undefined);
        const saved = updateStore((s) => {
            for (const key of STORE_FLAGS) if (flags[key]) s[key] = [...new Set([...(s[key] ?? []), id])];
            if (flags.neverSettle) s.neverSettle = [...new Set([...(s.neverSettle ?? []), id])];
            // Snoozed when deleted: snoozed again, while its time is still ahead (past it, it's back awake).
            if (flags.snoozedUntil !== undefined && flags.snoozedUntil > engine.now()) s.snoozed = { ...s.snoozed, [id]: { until: flags.snoozedUntil } };
            // Brought back: not settled by itself straight away for having been idle.
            notePlay(s, id, engine.now());
            // What it suggested counts again, for its row and for the other sessions in its repository.
            if (s.suggested?.some((k) => k.session === id)) s.suggested = s.suggested.map(({ trashed, ...k }) => (k.session === id ? k : { ...k, ...(trashed ? { trashed } : {}) }));
        });
        if (flags.snoozedUntil !== undefined) engine.flags.armAlarm();
        // In whichever list it's in: without its flags saved, it's back as an active one.
        const summary = engine.listSessions(1000).find((s) => s.id === id) ?? engine.listSessions(1000, true).find((s) => s.id === id);
        if (summary) engine.broadcast({ type: "sessions.upsert", session: summary });
        if (!saved && (STORE_FLAGS.some((key) => flags[key]) || flags.neverSettle || flags.snoozedUntil !== undefined)) client.send({ type: "toast", level: "warn", message: `The session is back, but its pin and archived state couldn't be saved to ${storeFile()}.` });
        return null;
    },
    async "session.export"(engine, client, p) {
        return { markdown: engine.runtime(p.id, true).transcript.exportMarkdown() };
    },
} satisfies HandlersFor<keyof SessionListMethods>;
