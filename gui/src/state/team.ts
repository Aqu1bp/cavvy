// Orchestrated work in the window (docs/orchestrate.md): the machines its agents may run on, and starting, pausing and
// stopping it. Loaded when it's first used: what every window starts with is in state/orchestrate.ts.

import { createSignal } from "solid-js";
import type { PermissionModeId, SessionState, WorkPlace, WorkView } from "@shared/protocol";
import { app, homeKey, homeOn, homeShownMode, homeSettings, handleFor, machineOf, reportError, rpc, rpcFor, senderSession, startPicked, activate, toast } from "./app";
import { farId, peerServer, remotePeer } from "../../../src/agent/peer-address";
import { machine, os } from "../lib/platform";
import { toWire, type Attachment } from "../lib/attachments";
import { setInspectorPane, shellLayout } from "./ui";
import { setPrefs } from "./prefs";
import { setAskAuto, setTeamOn } from "./orchestrate";

/** The machines left out, by project: those found later are in. */
const [leftOut, setLeftOut] = createSignal<Readonly<Record<string, readonly string[]>>>({});
/** The machines last listed, for the prompt being sent: all of them when none were. */
let listed: readonly WorkPlace[] = [];
export const placesListed = (list: readonly WorkPlace[]) => ((listed = list), list);

const here = () => homeKey(app.homeCwd ?? "", homeOn());
export const placeOn = (p: WorkPlace) => !p.problem && !leftOut()[here()]?.includes(p.name);
export function togglePlace(name: string) {
    const out = leftOut()[here()] ?? [];
    setLeftOut({ ...leftOut(), [here()]: out.includes(name) ? out.filter((n) => n !== name) : [...out, name] });
}

/** The work a session belongs to, as its lead has it. */
export function teamOf(st: SessionState | undefined): { id: string; view: WorkView } | undefined {
    const w = st?.orchestrate;
    if (!w) return undefined;
    if (w.role === "lead") return { id: st!.id, view: w };
    if (w.team) return { id: w.lead.id, view: w.team };
    // An agent on another machine: its lead's chat has the team, where this window has that open.
    const lead = remotePeer(w.lead.id)?.id;
    const view = lead && handleFor(lead)?.view.state.orchestrate;
    return view && view.role === "lead" ? { id: lead, view } : undefined;
}

/** Opens the chat of one of the work's agents, or its lead's: on whichever machine it is, named as `from`'s names it. */
export function openAgent(id: string, from = app.activeId) {
    const here = (from ? machineOf(from) : machine) ?? "";
    const at = farId(id) ? senderSession(id, here, (name) => peerServer(name, !!here, os === "macos")) : id;
    if (at) void activate(at).catch(reportError);
    else toast("Couldn't locate this chat", "warn");
}

const runsAlone = (m: PermissionModeId | undefined) => m === "auto" || m === "bypassPermissions";

/** Starts it, and shows its lead. False: nothing was started, and the prompt stays in the box. */
export async function startTeam(text: string, attachments: Attachment[], from?: string): Promise<boolean> {
    const asked = app.activeId;
    const st = handleFor(asked)?.view.state;
    const cwd = st?.cwd ?? app.homeCwd;
    if (!cwd) return false;
    let mode = st?.mode ?? homeShownMode() ?? homeSettings().defaultMode;
    if (!runsAlone(mode)) {
        const yes = await new Promise<boolean>((answer) => setAskAuto({ answer }));
        setAskAuto(undefined);
        if (!yes) return false;
        mode = "auto";
    }
    try {
        const { id } = await rpcFor(asked).call("orchestrate.start", { cwd, text, mode: mode as PermissionModeId, ...toWire(attachments), from: from ?? (asked ? undefined : startPicked(cwd, homeOn())), machines: leftOut()[here()]?.length ? listed.map((p) => p.name).filter((n) => !leftOut()[here()]!.includes(n)) : undefined, asked });
        await activate(id);
        setTeamOn(false);
        return true;
    } catch (e) {
        reportError(e);
        return false;
    }
}

export const controlTeam = (id: string, action: "pause" | "resume" | "stop") => rpc.call("orchestrate.control", { id, action }).catch(reportError);

/** Its lead knows what was built and why: it writes the pull request. */
export const createPullRequest = (id: string) => rpc.call("session.send", { id, text: "Create a pull request for this branch." }).catch(reportError);

/** The side panel's Team tab. */
export function showTeam() {
    setInspectorPane("team");
    setPrefs("panel", true);
}

/** As the plan arrives: beside the conversation where there's room for both. */
export function offerTeam() {
    if (shellLayout().inspector.mode === "dock") showTeam();
}
