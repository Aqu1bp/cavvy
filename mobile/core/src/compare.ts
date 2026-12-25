// One prompt to several models, on the machine Home is on: the window's own steps (gui/src/lib/run-sheet.ts), as a
// sheet. The window offers it on its own machine alone; every machine here is another one, so it's asked of that one.

import type { Rpc } from "../../../gui/src/lib/rpc";
import { blockedBy, toWire } from "../../../gui/src/lib/attachments";
import { basename } from "@words/format";
import { branchName } from "../../../gui/src/lib/home-project";
import { modelName, runModelName } from "../../../gui/src/lib/model-name";
import { createRunSheet } from "../../../gui/src/lib/run-sheet";
import { createEffect, createRoot, createSignal, on } from "solid-js";
import { activate } from "../../../gui/src/state/navigation";
import { app, homeOn, linkedMachine, rpcFor } from "../../../gui/src/state/app";
import { clearHomeChoice, homeShownMode, homeStartsFrom, startPicked } from "../../../gui/src/state/home";
import { homeSettings, modelsFor } from "../../../gui/src/state/machines";
import { refreshSessions } from "../../../gui/src/state/sessions";
import { toast } from "../../../gui/src/state/toasts";
import { comparePicks, setComparePicks } from "../../../gui/src/state/ui";
import { act } from "./act";
import { boxFor, misplaced, typed } from "./composer";
import { page, type PageRow } from "./page";

let link: Rpc | undefined;
const run = createRunSheet({
    start: (req, confirmPaid) => link!.call("runs.start", { path: req.path, models: req.models, text: req.text, ...toWire(req.attachments), mode: req.mode, from: req.from, confirmPaid }),
    trust: (folder, trust) => link!.call("projects.trust", { path: folder, trust }),
    refresh: () => void refreshSessions(),
});
/** Put away while the models start: it's back once there's something to say or ask. */
const [hidden, setHidden] = createSignal(false);
createRoot(() => createEffect(on(() => run.sheet()?.phase.kind, () => void setHidden(false))));
export const runOpen = () => Boolean(run.sheet()) && !hidden();
export const closeRun = () => (run.sheet()?.phase.kind === "starting" ? void setHidden(true) : run.close());

export async function sendToSeveral(text: string | undefined, draft?: string): Promise<{ how: "sent" | "kept" }> {
    const b = boxFor(undefined);
    const why = misplaced(b, draft);
    if (why) return typed(undefined, text ?? "", undefined, draft), toast(why), { how: "kept" };
    // The same text again would be another draft to the run that's to clear it.
    if (text !== undefined && text !== b.draft.text()) b.draft.setText(text);
    // One is still starting: that's what's shown.
    if (run.sheet()) return setHidden(false), { how: "kept" };
    const at = b.draft.capture();
    const models = modelsFor(undefined).flatMap((g) => g.models).filter((m) => comparePicks()!.includes(m.ref));
    const blocked = blockedBy(at.draft.attachments, models.every((m) => m.supportsPdf !== false), models.every((m) => m.supportsImages !== false));
    if (blocked) return toast(blocked, "warn"), { how: "kept" };
    link = rpcFor(undefined);
    const path = app.homeCwd!, where = homeOn(), start = startPicked(path, where);
    const ok = await run.startRun({ path, from: homeStartsFrom(), models: comparePicks()!, text: at.draft.text, attachments: [...at.draft.attachments], mode: homeShownMode() ?? homeSettings().defaultMode ?? "acceptEdits" });
    if (ok) b.draft.clearSent(at, false), b.setRev((n) => n + 1), setComparePicks(undefined), clearHomeChoice(path, where, { start });
    return { how: ok ? "sent" : "kept" };
}

act({
    "run.confirm": () => run.confirm(),
    "run.trust": (p) => run.decide(p.folder, p.yes),
    "run.open": (p) => (run.close(), activate(p.id), { open: p.id }),
    "run.close": () => run.close(),
});

page("run", () => () => {
    const s = run.sheet();
    if (!s) return undefined;
    const p = s.phase;
    const n = s.req.models.length;
    const note = (label: string, tone?: PageRow["tone"]): PageRow => ({ k: "note", id: "note", label, tone });
    const sub = `“${s.req.text.replace(/\s+/g, " ").trim().slice(0, 90) || "Attached files"}”`;
    switch (p.kind) {
        case "starting":
            return { title: `Starting ${n} models…`, sub, sections: [{ rows: s.req.models.map((m) => ({ k: "row", id: m, provider: m.split(":")[0], label: modelName(m), detail: "Creating its worktree…", busy: true })) }] };
        case "confirm":
            return { title: "Start paid models?", sub, sections: [{ rows: [note(p.message)] }], buttons: [{ k: "button", id: "yes", label: `Start ${n} models`, tone: "accent", do: ["run.confirm"] }] };
        case "trust":
            return {
                title: "Trust this project first?", sub, sections: [{ rows: [note(p.message)] }],
                buttons: [
                    { k: "button", id: "yes", label: `Trust ${basename(p.folder)} and start`, tone: "accent", do: ["run.trust", { folder: p.folder, yes: true }] },
                    p.project && { k: "button", id: "no", label: "Open without its configuration", do: ["run.trust", { folder: p.folder, yes: false }] },
                ],
            };
        case "done":
            return {
                title: `Sent to ${p.results.filter((r) => r.ok).length} of ${p.results.length} models`, sub,
                sections: [{ foot: `Each worktree starts from ${s.req.from ? branchName(s.req.from) : `${basename(s.req.path)}'s last commit`}.`, rows: p.results.map((r) => ({ k: "row", id: r.model, provider: r.model.split(":")[0], label: runModelName(r), detail: r.ok ? r.branch : r.error, tone: r.ok ? undefined : "danger", do: r.ok && r.sessionId ? ["run.open", { id: r.sessionId }] : undefined, closes: true })) }],
            };
        default:
            return { title: p.kind === "unknown" ? "Run outcome unknown" : "The run didn't start", sub, sections: [{ rows: [note(p.message, p.kind === "error" ? "danger" : undefined)] }] };
    }
});
export { linkedMachine };
