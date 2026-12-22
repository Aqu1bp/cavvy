// The session's browser and simulator: where each stands, and what's asked of it. The pictures don't come through here:
// Swift opens the machine's picture socket itself (`stream`), as the window's panes do (BrowserPane, SimulatorPane).

import { createEffect, createSignal, on, onCleanup } from "solid-js";
import { addressOf, currentTab, paneStatus, tabLabel } from "../../../../gui/src/lib/browser";
import { AGENT_ACTIVE_MS, deviceDetail, paneNote, takenNote } from "../../../../gui/src/lib/simulator";
import { app, connFor, handleFor, reportError, rpc } from "../../../../gui/src/state/app";
import { adoptBrowserState, browserState, browserUnseen, loadBrowserState, setBrowserShown } from "../../../../gui/src/state/browser";
import { adoptSimulatorState, loadSimulatorState, setSimulatorShown, simulatorOffered, simulatorState, simulatorUnseen } from "../../../../gui/src/state/simulator";
import { act } from "../act";
import { machineOfKey } from "../hub";
import { openExternal, windowKey } from "../platform";
import { ask } from "../shims";
import { view } from "../view";
import { awayLine } from "./sessions";

const ready = (id: string) => connFor(id) === "open" && Boolean(handleFor(id)?.ready());

/** What a session has open beside the conversation: for the marks on its panels' buttons. */
view<{ id: string }>("panels", ({ id }) => {
    createEffect(on(() => ready(id), (r) => {
        if (!r) return;
        void loadBrowserState(id).catch(() => undefined);
        void loadSimulatorState(id).catch(() => undefined);
    }));
    return () => ({ browser: { tabs: browserState(id)?.tabs.length || undefined, unseen: browserUnseen(id) || undefined }, simulator: { offered: simulatorOffered(id) || undefined, on: simulatorState(id)?.status === "ready" || undefined, unseen: simulatorUnseen(id) || undefined } });
});

view<{ id: string }>("browser", ({ id }) => {
    setBrowserShown(id, true);
    onCleanup(() => setBrowserShown(id, false));
    createEffect(on(() => ready(id), (r) => r && void loadBrowserState(id).catch(() => undefined)));
    return () => {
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
    /** Where the pictures of a session's browser or simulator come from, and what to open that with. */
    async stream(p) {
        const m = machineOfKey(app.sessions.find((s) => s.id === p.id)?.machine ?? app.archived.find((s) => s.id === p.id)?.machine);
        if (!m) throw new Error("That machine was removed.");
        const r = await ask<{ port: number; token: string }>("connect", { id: m.id, relay: m.relay });
        return { url: `ws://127.0.0.1:${r.port}/browser-stream`, protocols: ["cavvy.v1", `auth.${r.token}`, `window.${windowKey()}`] };
    },
    async "browser.do"(p) {
        try {
            adoptBrowserState(p.id, await rpc.call("browser.command", { id: p.id, command: p.command, ...(p.url !== undefined && { url: p.url }), ...(p.tab !== undefined && { tab: p.tab }) }));
        } catch (e) {
            reportError(e);
        }
    },
    "browser.answer": (p) => rpc.call("browser.dialog", { id: p.id, accept: p.accept, text: p.text, tab: p.tab }).catch(reportError),
    "browser.pick": (p) => rpc.call("browser.choose", { id: p.id, index: p.index, tab: p.tab, list: p.list }).catch(reportError),
    "browser.find": (p) => rpc.call("browser.find", { id: p.id, query: p.query, step: p.step, tab: p.tab }),
    /** On the phone itself: a page only that machine reaches comes over the connection, on a port here. */
    async "browser.outside"(p) {
        const u = new URL(p.url);
        const m = machineOfKey(app.sessions.find((s) => s.id === p.id)?.machine ?? app.archived.find((s) => s.id === p.id)?.machine);
        if (m && /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|.+\.localhost)$/.test(u.hostname) && u.protocol === "http:") {
            const port = await ask<number>("forward", { id: m.id, relay: m.relay, port: Number(u.port) || 80 });
            return openExternal(`http://localhost:${port}${u.pathname}${u.search}${u.hash}`);
        }
        return openExternal(p.url);
    },
    async "simulator.do"(p) {
        try {
            adoptSimulatorState(p.id, await rpc.call("simulator.command", { id: p.id, command: p.command, ...(p.udid && { udid: p.udid }) }));
        } catch (e) {
            reportError(e);
        }
    },
});
