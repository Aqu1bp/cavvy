// The session's browser and simulator: where each stands, and what's asked of it. The pictures don't come through here:
// Swift opens the machine's picture socket itself (`stream`), as the window's panes do (BrowserPane, SimulatorPane).

import { createEffect, createSignal, on, onCleanup } from "solid-js";
import type { BrowserState, SimulatorState, Turn } from "@shared/protocol";
import { addressOf, currentTab, paneStatus, tabLabel } from "../../../../gui/src/lib/browser";
import { AGENT_ACTIVE_MS, deviceDetail, paneNote, takenNote } from "../../../../gui/src/lib/simulator";
import { toolKind } from "../../../../gui/src/lib/tool-words";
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

/** One picture in chat, of the last screen the agent used this turn. A turn's calls also work when
 * opening a session mid-turn and when the agent used an existing page without navigating. */
function chatPreview(turn: Turn, browser?: BrowserState, simulator?: SimulatorState) {
    const tab = currentTab(browser);
    const page = browser?.status === "ready" && !browser.onMac && tab?.owner === "agent" && !tab.failed && !tab.crashed && addressOf(tab.url)
        ? { kind: "browser", tab: tab.id, title: tabLabel(tab) } : undefined;
    const device = simulator?.status === "ready" && simulator.device;
    const screen = device ? { kind: "simulator", device: device.udid, ipad: device.kind === "ipad", title: device.name } : undefined;
    if (!page && !screen) return;
    // The device reports actions directly too, including ones taken by a sub-agent.
    const acted = simulator?.agentAt;
    const used = acted !== undefined && turn.startedAt !== undefined && acted >= turn.startedAt;
    for (let i = turn.blocks.length - 1; i >= 0; i--) {
        const b = turn.blocks[i]!;
        if (b.t !== "tool" || (b.status !== "running" && b.status !== "ok")) continue;
        const name = toolKind(b.name);
        if (name.startsWith("Simulator") && b.input?.action !== "list") return screen;
        if (name.startsWith("Browser") && b.input?.action !== "list_tabs") {
            return used && acted > (b.startedAt ?? Infinity) ? screen : page;
        }
    }
    return used ? screen : undefined;
}

/** What a session has open beside the conversation: its preview and the marks on its panels' buttons. */
view<{ id: string }>("panels", ({ id }) => {
    createEffect(on(() => ready(id), (r) => {
        if (!r) return;
        void loadBrowserState(id).catch(() => undefined);
        void loadSimulatorState(id).catch(() => undefined);
    }));
    const preview = () => {
        const t = handleFor(id)?.view.turns.at(-1);
        if (t?.status !== "running" || !ready(id)) return;
        const picture = chatPreview(t, browserState(id), simulatorState(id));
        if (!picture) return;
        const key = `preview:${t.id}:${picture.kind}`;
        if (isOpen(id, key, true)) return { ...picture, key };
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
            ready: ready(id), away: ready(id) ? undefined : awayLine(id), status: paneStatus(s), error: s?.error, onMac: s?.onMac || undefined,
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
            ready: ready(id), away: ready(id) ? undefined : awayLine(id), status: s?.status, note: paneNote(s), device: s?.device && { id: s.device.udid, name: s.device.name, detail: deviceDetail(s.device), kind: s.device.kind }, screen: s?.screen, agent: using() || undefined,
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
        const r = await ask<{ port: number; token: string }>("connect", { id: m.id, relay: m.relay });
        return { url: `ws://127.0.0.1:${r.port}/browser-stream`, protocols: ["cavvy.v1", `auth.${r.token}`, `window.${windowKey()}`] };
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
