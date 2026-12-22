// One prompt to several models, on the machine Home is on: the window's own steps (gui/src/lib/run-sheet.ts), as a
// sheet. The window offers it on its own machine alone; every machine here is another one, so it's asked of that one.

import type { Rpc } from "../../../gui/src/lib/rpc";
import { toWire } from "../../../gui/src/lib/attachments";
import { basename } from "../../../gui/src/lib/format";
import { modelName, runModelName } from "../../../gui/src/lib/model-name";
import { createRunSheet } from "../../../gui/src/lib/run-sheet";
import { activate, app, homeShownMode, homeSettings, linkedMachine, refreshSessions, rpcFor } from "../../../gui/src/state/app";
import { comparePicks, setComparePicks } from "../../../gui/src/state/ui";
import { act } from "./act";
import { boxFor } from "./composer";
import { page, type PageRow } from "./page";

let link: Rpc | undefined;
const run = createRunSheet({
    start: (req, confirmPaid) => link!.call("runs.start", { path: req.path, models: req.models, text: req.text, ...toWire(req.attachments), mode: req.mode, confirmPaid }),
    trust: (folder, trust) => link!.call("projects.trust", { path: folder, trust }),
    refresh: () => void refreshSessions(),
});
export const runOpen = () => Boolean(run.sheet());
export const closeRun = () => run.close();

export async function sendToSeveral(text: string | undefined): Promise<{ how: "sent" | "kept" }> {
    const b = boxFor(undefined);
    if (text !== undefined) b.draft.setText(text);
    const at = b.draft.capture();
    link = rpcFor(undefined);
    const ok = await run.startRun({ path: app.homeCwd!, models: comparePicks()!, text: at.draft.text, attachments: [...at.draft.attachments], mode: homeShownMode() ?? homeSettings().defaultMode ?? "acceptEdits" });
    if (ok) b.draft.clearSent(at, false), b.setRev((n) => n + 1), setComparePicks(undefined);
    return { how: ok ? "sent" : "kept" };
}

act({
    "run.confirm": () => run.confirm(),
    "run.trust": (p) => run.decide(p.folder, p.yes),
    "run.open": (p) => (run.close(), activate(p.id)),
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
                sections: [{ foot: `Each worktree starts from ${basename(s.req.path)}'s last commit.`, rows: p.results.map((r) => ({ k: "row", id: r.model, provider: r.model.split(":")[0], label: runModelName(r), detail: r.ok ? r.branch : r.error, tone: r.ok ? undefined : "danger", do: r.ok && r.sessionId ? ["run.open", { id: r.sessionId }] : undefined, closes: true })) }],
            };
        default:
            return { title: p.kind === "unknown" ? "Run outcome unknown" : "The run didn't start", sub, sections: [{ rows: [note(p.message, p.kind === "error" ? "danger" : undefined)] }] };
    }
});
export { linkedMachine };
