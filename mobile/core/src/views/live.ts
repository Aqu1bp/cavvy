// The session's browser and simulator: where each stands, and what's asked of it. The pictures don't come through here:
// Swift opens the machine's picture socket itself (`stream`), as the window's panes do (BrowserPane, SimulatorPane).

import { loopbackSocket, socketProtocols, STREAM_PATH, type SocketAddress } from "../../../../src/server/socket-wire";
import { createEffect, createSignal, on, onCleanup } from "solid-js";
import type { BrowserState, SimulatorState } from "@shared/protocol";
import { latestScreen, workTurns } from "../../../../gui/src/lib/agent-screen";
import { addressOf, currentTab, paneStatus, tabLabel } from "../../../../gui/src/lib/browser";
import { AGENT_ACTIVE_MS, deviceDetail, paneNote, takenNote } from "../../../../gui/src/lib/simulator";
import { handOver } from "../../../../gui/src/state/actions";
import { app, awayMachine, connFor, connOn, handleFor, homeOn, reportError, rpc, rpcFor } from "../../../../gui/src/state/app";
import { adoptBrowserState, browserState, browserUnseen, loadBrowserState, setBrowserShown } from "../../../../gui/src/state/browser";
import { adoptSimulatorState, loadSimulatorState, setSimulatorShown, simulatorOffered, simulatorState, simulatorUnseen } from "../../../../gui/src/state/simulator";
import { act } from "../act";
import { isOpen } from "../folds";
import { machineOfKey } from "../hub";
import { openAt } from "../links";
import { windowKey } from "../platform";
import { ask } from "../shims";
import { view } from "../view";
import { awayLine } from "./sessions";

/** The new-session screen's browser: a folder's own, on its machine, before there's a session (BrowserPane's ProjectBrowser). */
let folder: { id: string; cwd: string; on: string; link: ReturnType<typeof rpcFor> } | undefined;
let folderHeard: (() => void) | undefined;
const [lost, setLost] = createSignal<string>();
const folderOf = (id: string) => (folder?.id === id ? folder : undefined);
const machineAt = (id: string) => machineOfKey(folderOf(id)?.on ?? app.sessions.find((s) => s.id === id)?.machine ?? app.archived.find((s) => s.id === id)?.machine ?? awayMachine(id));
/** Its machine's connection: a folder's id isn't a session the window knows. */
const at = (id: string) => folderOf(id)?.link ?? rpc;
/** Its first message takes the pages along, as the window's do: waited for this long at most. */
const CARRY_MS = 2000;
handOver.pages = (session, cwd, on) => {
    const from = folder;
    if (!from || from.cwd !== cwd || from.on !== on || !browserState(from.id)?.tabs.length) return Promise.resolve();
    folder = undefined;
    return Promise.race([from.link.call("projects.browserMove", { sessionId: session }).then((r) => r && adoptBrowserState(session, r.state), reportError), new Promise((r) => setTimeout(r, CARRY_MS))]);
};

const ready = (id: string) => (id.startsWith("project-") ? connOn(folderOf(id)?.on) === "open" : false) || connFor(id) === "open" && Boolean(handleFor(id)?.ready());

/** Said over what was last seen, as the conversation says it: also while its connection only looks open. */
const away = (id: string) => (ready(id) && folderOf(id) ? undefined : awayLine(id));

/** One picture in chat, of the last screen the agent used (`screen`). `ratio`: its width over its height, so it takes its room before its first picture comes. */
function chatPreview(screen: ReturnType<typeof latestScreen>, browser?: BrowserState, simulator?: SimulatorState) {
    if (screen === "browser") {
        const tab = currentTab(browser);
        if (browser?.status === "ready" && !browser.onMac && tab?.owner === "agent" && !tab.failed && !tab.crashed && addressOf(tab.url)) return { kind: screen, tab: tab.id, title: tabLabel(tab) };
    } else if (screen && simulator?.status === "ready" && simulator.device) {
        const { device, screen: s } = simulator;
        return { kind: screen, device: device.udid, ipad: device.kind === "ipad", title: device.name, ratio: s && s.width / s.height };
    }
}

/** What a session has open beside the conversation: its preview and the marks on its panels' buttons. */
view<{ id: string }>("panels", ({ id }) => {
    createEffect(on(() => ready(id), (r) => {
        if (!r) return;
        void loadBrowserState(id).catch(() => undefined);
        void loadSimulatorState(id).catch(() => undefined);
    }));
    const preview = () => {
        const turns = handleFor(id)?.view.turns;
        if (turns?.at(-1)?.status !== "running" || !ready(id)) return;
        const picture = chatPreview(latestScreen(turns, simulatorState(id)?.agentAt, browserState(id)?.agentAt), browserState(id), simulatorState(id));
        if (!picture) return;
        const key = (turn: string) => `preview:${turn}:${picture.kind}`;
        if (workTurns(turns).every((t) => isOpen(id, key(t.id), true))) return { ...picture, key: key(turns.at(-1)!.id) };
    };
    return () => ({
        preview: preview(),
        browser: { tabs: browserState(id)?.tabs.length || undefined, unseen: browserUnseen(id) || undefined },
        simulator: { offered: simulatorOffered(id) || undefined, on: simulatorState(id)?.status === "ready" || undefined, unseen: simulatorUnseen(id) || undefined },
    });
});

view<{ id: string }>("browser", ({ id }) => {
    setBrowserShown(id, true);
    onCleanup(() => setBrowserShown(id, false));
    createEffect(on(() => ready(id), (r) => {
        const f = folderOf(id);
        if (!r) return;
        // A folder's browser ends with the connection it was opened over.
        if (f) f.link.call("browser.state", { id }).then((s) => adoptBrowserState(id, s), () => setLost(id));
        else void loadBrowserState(id).catch(() => undefined);
    }));
    return () => {
        if (lost() === id) return { gone: true };
        const s = browserState(id);
        const t = currentTab(s);
        return {
            ready: ready(id), away: away(id), status: paneStatus(s), error: s?.error, onMac: s?.onMac || undefined,
            tabs: (s?.tabs ?? []).map((x) => ({ id: x.id, label: tabLabel(x), url: addressOf(x.url), on: x.id === s!.active || undefined, loading: x.loading || undefined, agent: x.owner === "agent" || undefined })),
            tab: t && { id: t.id, label: tabLabel(t), url: addressOf(t.url), loading: t.loading || undefined, back: t.canGoBack || undefined, forward: t.canGoForward || undefined, crashed: t.crashed || undefined, dialog: t.dialog, choice: t.choice },
        };
    };
});

view<{ id: string }>("simulator", ({ id }) => {
    setSimulatorShown(id, true);
    onCleanup(() => setSimulatorShown(id, false));
    createEffect(on(() => ready(id), (r) => r && void loadSimulatorState(id).catch(() => undefined)));
    const [using, setUsing] = createSignal(false);
    createEffect(on(() => simulatorState(id)?.agentAt, (t) => {
        const left = t === undefined ? 0 : t + AGENT_ACTIVE_MS - Date.now();
        setUsing(left > 0);
        if (left <= 0) return;
        const timer = setTimeout(() => setUsing(false), left);
        onCleanup(() => clearTimeout(timer));
    }));
    return () => {
        const s = simulatorState(id);
        return {
            ready: ready(id), away: away(id), status: s?.status, note: paneNote(s), device: s?.device && { id: s.device.udid, name: s.device.name, detail: deviceDetail(s.device), kind: s.device.kind }, screen: s?.screen, agent: using() || undefined,
            devices: (s?.devices ?? []).map((d) => ({ id: d.udid, name: d.name, detail: deviceDetail(d), on: d.udid === s!.device?.udid || undefined, up: d.state === "booted" || undefined })),
            taken: takenNote(s?.inputCut, s?.inputUncertain), noButtons: s?.inputCut?.includes("buttons") || undefined,
        };
    };
});

act({
    async "browser.folder"() {
        const [cwd, on_] = [app.homeCwd!, homeOn()!];
        const link = rpcFor(undefined);
        const { id } = await link.call("projects.browser", { cwd });
        folder = { id, cwd, on: on_, link };
        // What its pages do comes over that machine's connection: a folder's id isn't a session the window listens for.
        folderHeard?.();
        folderHeard = link.onEvent((e) => e.type === "browser.state" && e.sessionId === id && adoptBrowserState(id, e.state));
        return { id };
    },
    /** Where the pictures of a session's browser or simulator come from, and what to open that with. */
    async stream(p) {
        const m = machineAt(p.id);
        if (!m) throw new Error("That machine was removed.");
        const r = await ask<SocketAddress>("connect", { id: m.id, relay: m.relay, brings: m.brings });
        return { url: loopbackSocket(r.port, STREAM_PATH), protocols: socketProtocols(r.token, windowKey()) };
    },
    async "browser.do"(p) {
        try {
            adoptBrowserState(p.id, await at(p.id).call("browser.command", { id: p.id, command: p.command, ...(p.url !== undefined && { url: p.url }), ...(p.tab !== undefined && { tab: p.tab }) }));
        } catch (e) {
            reportError(e);
        }
    },
    "browser.answer": (p) => at(p.id).call("browser.dialog", { id: p.id, accept: p.accept, text: p.text, tab: p.tab }).catch(reportError),
    "browser.pick": (p) => at(p.id).call("browser.choose", { id: p.id, index: p.index, tab: p.tab, list: p.list }).catch(reportError),
    "browser.find": (p) => at(p.id).call("browser.find", { id: p.id, query: p.query, step: p.step, tab: p.tab }),
    /** On the phone itself: a page only that machine reaches comes over the connection, on a port here. */
    async "browser.outside"(p) {
        await openAt(machineAt(p.id), p.url).catch(reportError);
    },
    async "simulator.do"(p) {
        try {
            adoptSimulatorState(p.id, await rpc.call("simulator.command", { id: p.id, command: p.command, ...(p.udid && { udid: p.udid }) }));
        } catch (e) {
            reportError(e);
        }
    },
});
