import type { LendingMethods } from "../protocol";
import type { ImagePart } from "../../providers/types";
import { MAX_GUESTS } from "../guests";
import { Engine } from "../engine";
import { str, optStr, browserCall, num, fields } from "./args";
import { choiceOf } from "../far-peers";
import { RpcError } from "../../util/rpc-error";
import { homedir } from "os";
import { loadSettings } from "../../config/settings";
import { PERMISSION_MODES, type PermissionMode } from "../../permissions/modes";
import { LENDABLE, type Lendable } from "../../tools/lent";
import { browserToLend } from "../../tools/browser-tools";
import { simulatorsToLend } from "../../tools/simulator-tools";
import { peerOps } from "../session-peers";
import { checkMessage, PeerError } from "../../agent/peers";
import { simulatorOutlook } from "../../simulator/session";
import type { HandlersFor } from "./handler";

/** Asked by the user's own computer, about this server's sessions (far-peers.ts). */
async function asPeer<T>(engine: Engine, ask: (ops: ReturnType<typeof peerOps>) => T | Promise<T>): Promise<T> {
    if (!engine.away) throw new RpcError("Only a server is asked about its sessions this way.", "unsupported");
    const ops = peerOps(engine.peerHost(), true);
    try {
        return await ask(ops);
    } catch (e) {
        if (e instanceof PeerError) throw new RpcError(e.message, "peer");
        throw e;
    }
}

/** The session on another machine that starts or messages one here. */
function askedBy(v: unknown): { id: string; title: string; mode: PermissionMode } {
    const f = fields(v) ?? {};
    // Named as this server names another machine's session (`mac/<id>`, `box/<id>`): shown in the message.
    const id = str(f.id, "from.id");
    if (!/^[\w.-]{1,40}\/[\w.-]{1,120}$/.test(id)) throw new RpcError("That message names no session it's from.", "invalid");
    // A session it starts here is no freer than that one: not guessed.
    const mode = PERMISSION_MODES.find((m) => m === f.mode);
    if (!mode) throw new RpcError("That message doesn't say what mode its session runs in.", "invalid");
    return { id, title: typeof f.title === "string" ? f.title.slice(0, 300) : "", mode };
}

export const lending = {
    async "offers.set"(engine, client, p) {
        // Only a server takes what another machine lends: the user's own machine is lent nothing by a client.
        if (!engine.o.away) throw new RpcError("This machine isn't lent tools.", "unsupported");
        const kinds = (Array.isArray(p.kinds) ? p.kinds : []).filter((k: unknown): k is Lendable => LENDABLE.includes(k as Lendable));
        engine.lending.setLender(client, kinds, false, PERMISSION_MODES.find((m) => m === p.mode) ?? "default");
        return null;
    },
    async "offers.browsing"(engine, client, p) {
        if (!engine.o.away || !engine.lending.lenders.get(client)?.kinds.includes("browser")) return null;
        const sessionId = typeof p.sessionId === "string" && /^[\w.-]{1,120}$/.test(p.sessionId) ? p.sessionId : undefined;
        if (!sessionId) return null;
        let set = engine.browsers.macBrowsing.get(client);
        if (p.open === true) {
            if (!set) engine.browsers.macBrowsing.set(client, (set = new Set()));
            if (set.size < MAX_GUESTS) set.add(sessionId);
        } else {
            set?.delete(sessionId);
        }
        const rt = engine.runtimes.get(sessionId);
        // Pages the user opened there, or moved there, are the session's as much as those its agent opened:
        // its next call is told if that Mac has gone (browser-tools.ts).
        if (rt) rt.toolState.lentBrowser = p.open === true ? (rt.toolState.lentBrowser ?? { active: true }) : undefined;
        if (rt) engine.browsers.sendBrowser(sessionId, rt.browser.state());
        return null;
    },
    async "offers.session"(engine, client, p) {
        // Asked by this machine's own windows: a server's Cavvy lends nothing.
        if (engine.o.away) throw new RpcError("This machine lends nothing.", "unsupported");
        const name = str(p.name, "name");
        const sessionId = str(p.sessionId, "sessionId");
        if (!/^[\w.-]{1,120}$/.test(sessionId)) throw new RpcError("That isn't a session's id.", "invalid");
        if (!(await engine.machines.servers(client)).list().some((s) => s.name === name)) throw new RpcError(`No server is called ${name}.`, "invalid");
        // A window on this machine that shows that session (a server's, opened here) hears how it changes, as the
        // windows on that server do (lentChanged, sendSimulator).
        if (!client.machine) (client.lentShown ??= new Set()).add(`${name}\0${sessionId}`);
        let opening = engine.lending.guests.get(`${name}\0${sessionId}`);
        const settings = loadSettings(homedir(), { trusted: false });
        // The user started or chose a device in the Simulator pane, or opened a page in the Browser pane.
        const openSim = (p.open === true || p.open === "simulator") && simulatorsToLend(settings);
        const openBr = p.open === "browser" && browserToLend(settings);
        if (!opening && (openSim || openBr)) {
            opening = engine.lending.guestFor(name, { id: sessionId, title: optStr(p.title) ?? "" });
            if (!opening) throw new RpcError(`This Mac's ${openBr ? "browser" : "Simulator"} is already in use by ${MAX_GUESTS} sessions on ${name}.`, "busy");
        }
        const rt = await opening?.catch(() => undefined);
        const lent = engine.lending.lentSession(rt);
        // What's shown here is what the server is to be told (settings.json may have been edited by hand since).
        engine.machines.serverLinks?.relendIfChanged(name);
        // Only looked at: nothing is made here for it, and the pane shows what could be started.
        return rt || !lent.offered ? lent : { ...lent, state: await simulatorOutlook(settings) };
    },
    async "offers.asking"(engine, client, p) {
        if (engine.o.away) throw new RpcError("This machine lends nothing.", "unsupported");
        const name = str(p.name, "name");
        return [...engine.runtimes.values()].flatMap((rt) => (rt.guestOf === name && rt.guestSession && rt.asks.length ? [{ sessionId: rt.guestSession.id, lent: engine.lending.lentSession(rt) }] : []));
    },
    async "offers.moveBrowser"(engine, client, p) {
        if (engine.o.away) throw new RpcError("This machine lends nothing.", "unsupported");
        const name = str(p.name, "name");
        const sessionId = str(p.sessionId, "sessionId");
        if (!/^[\w.-]{1,120}$/.test(sessionId)) throw new RpcError("That isn't a session's id.", "invalid");
        if (!(await engine.machines.servers(client)).list().some((s) => s.name === name)) throw new RpcError(`No server is called ${name}.`, "invalid");
        const settings = loadSettings(homedir(), { trusted: false });
        if (!browserToLend(settings)) throw new RpcError("This Mac's browser isn't available to lend right now.", "unavailable");
        if (!client.machine) (client.lentShown ??= new Set()).add(`${name}\0${sessionId}`);
        const opening = engine.lending.guestFor(name, { id: sessionId, title: optStr(p.title) ?? "" });
        if (!opening) throw new RpcError(`This Mac's browser is already in use by ${MAX_GUESTS} sessions on ${name}.`, "busy");
        const rt = await opening;
        engine.lending.guestTouched(rt);
        const urls = Array.isArray(p.urls) ? p.urls.filter((u: unknown): u is string => typeof u === "string") : [];
        const active = typeof p.active === "number" && Number.isInteger(p.active) ? p.active : undefined;
        await browserCall(() => rt.browser.openTabs(urls, active));
        const state = rt.browser.state();
        engine.lending.lentChanged(rt);
        return { id: rt.id, state };
    },
    async "peers.hub"(engine, client, p) {
        // Only a server is answered for by the user's computer: that computer answers for itself.
        if (!engine.o.away) throw new RpcError("This machine answers for its own sessions.", "unsupported");
        engine.peers.join(client);
        return null;
    },
    async "peers.result"(engine, client, p) {
        engine.peers.answer(client, str(p.callId, "callId"), typeof p.error === "string" ? { error: p.error } : { result: p.result });
        return null;
    },
    async "peers.list"(engine, client, p) {
        return await asPeer(engine, (ops) => ops.list({ query: optStr(p.query), limit: num(p.limit, 20) }));
    },
    async "peers.read"(engine, client, p) {
        return await asPeer(engine, (ops) => ops.read(str(p.id, "id"), choiceOf(p)) ?? null);
    },
    async "peers.start"(engine, client, p) {
        return await asPeer(engine, (ops) => {
            const from = askedBy(p.from);
            const prompt = checkMessage(p.prompt, "prompt");
            const model = optStr(p.model), effort = optStr(p.effort);
            return ops.start({ cwd: str(p.cwd, "cwd"), prompt, title: (optStr(p.title) ?? prompt).replace(/\s+/g, " ").trim().slice(0, 80), ...(model ? { model: model.slice(0, 200) } : {}), ...(effort ? { effort: effort.slice(0, 40) } : {}) }, from);
        });
    },
    async "peers.send"(engine, client, p) {
        return await asPeer(engine, (ops) => {
            const from = askedBy(p.from);
            return ops.send(str(p.id, "id"), checkMessage(p.message), from);
        });
    },
    async "offers.result"(engine, client, p) {
        const call = engine.lending.lentCalls.get(str(p.callId, "callId"));
        if (!call || call.client !== client) return null;
        const images = (Array.isArray(p.images) ? p.images : []).flatMap((v: unknown): ImagePart[] => {
            const i = fields(v);
            return i?.type === "image" && typeof i.mediaType === "string" && typeof i.data === "string" ? [{ type: "image", mediaType: i.mediaType, data: i.data }] : [];
        }).slice(0, 8);
        call.done({ content: typeof p.text === "string" ? p.text : "", ...(p.isError === true ? { isError: true } : {}), ...(images.length ? { images } : {}) });
        return null;
    },
} satisfies HandlersFor<keyof LendingMethods>;
