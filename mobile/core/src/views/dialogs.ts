// The window's dialogs as pages (views/sheets.ts says which is up): what each shows and what its buttons do, as the
// component of the same name in gui/src/components has it.

import { batch, createSignal, onCleanup } from "solid-js";
import { IMPLEMENT_MODES } from "@shared/protocol";
import { isSnoozeTime } from "../../../../src/server/snooze-rules";
import { MODE_CHOICES } from "../../../../gui/src/lib/permission-modes";
import { createPlanForm } from "../../../../gui/src/state/plan-form";
import { basename } from "../../../../gui/src/lib/format";
import { customProblem, snoozeChoices } from "../../../../gui/src/lib/snooze";
import { snoozeProblem, snoozeSessions } from "../../../../gui/src/state/row-actions";
import { createArchiveForm } from "../../../../gui/src/state/archive";
import { trustAndContinue } from "../../../../gui/src/state/actions";
import { createRewind } from "../../../../gui/src/state/rewind";
import { changedLabel, confirmRestore, restoreAction, rewindChoices, rewindPrompt } from "../../../../src/agent/rewind-options";
import { activate, app, rpc, setTrustRequest, toast, trustRequest } from "../../../../gui/src/state/app";
import { archiveRequest, folderPickerOpen, planDialog, setFolderPickerOpen, setPlanDialog, setRewindOpen } from "../../../../gui/src/state/ui";
import { act, formActions } from "../act";
import { words } from "../rows";
import { asked, page, type PageRow } from "../page";
import { short } from "../paths";
import { ignoredFiles } from "./home";
import { nameOn } from "./sessions";

const note = (id: string, label: string | undefined | false, tone?: PageRow["tone"]): PageRow | false => (label ? { k: "note", id, label, tone } : false);

// ---- TrustDialog
page("trust", () => {
    const r = trustRequest();
    const info = asked(() => (r?.link ?? rpc).call("projects.inspect", { path: r?.path ?? "" }));
    return () => {
        const q = trustRequest();
        if (!q) return undefined;
        const upgrade = q.purpose === "mcp-approval" || q.purpose === "agent";
        const files = upgrade ? [] : (info.get()?.needsTrust ?? []);
        const where = nameOn(q.on) || "this computer";
        const text = files.length ? `Its configuration (${files.join(", ")}) can run commands on ${where} without asking.` : q.purpose === "mcp-approval" ? "Trust it to approve its MCP servers." : q.purpose === "agent" && q.reason ? q.reason : `Configuration added to it later could run commands on ${where} without asking.`;
        return {
            title: "Do you trust the files in this folder?", sub: short(q.path), sections: [{ rows: [note("text", text)] }],
            buttons: [{ k: "button", id: "yes", label: "Trust this folder", tone: "accent", do: ["trust.answer", { yes: true }] }, !upgrade && { k: "button", id: "no", label: "Ignore its configuration", do: ["trust.answer", { yes: false }] }],
        };
    };
});
act({
    async "trust.answer"(p) {
        const r = trustRequest();
        if (!r) return;
        // Away at once: on a slow connection the answer takes a while to get there. Back if it doesn't.
        setTrustRequest(undefined);
        try {
            await trustAndContinue(r.path, p.yes, r.link);
        } catch (e) {
            if (!trustRequest()) setTrustRequest(r);
            throw e;
        }
        r.then();
    },
});

// ---- FolderPicker
page("folder", () => {
    const o = folderPickerOpen();
    const link = o?.link ?? rpc;
    const [path, setPath] = createSignal(o?.start ?? "~");
    const [naming, setNaming] = createSignal<string>();
    const [typed, setTyped] = createSignal("");
    const list = asked(() => link.call("fs.dirs", { path: path() }));
    const go = (p: string) => (setPath(p), setNaming(undefined), void list.again());
    // A path typed is gone to; anything else narrows the list.
    const isPath = () => /^[~/]/.test(typed().trim());
    act({
        "folder.go": (p) => go(p.path ?? p.text),
        "folder.find": (p) => void setTyped(p.text ?? ""),
        "folder.new": () => void setNaming(naming() === undefined ? "" : undefined),
        async "folder.make"(p) {
            const at = list.get()?.path;
            if (at && p.text?.trim()) go((await link.call("fs.mkdir", { path: at, name: p.text.trim() })).path);
        },
        async "folder.open"() {
            const r = folderPickerOpen();
            const at = isPath() ? (await link.call("fs.dirs", { path: typed().trim() })).path : list.get()?.path;
            setFolderPickerOpen(undefined);
            r?.then(at);
        },
    });
    return () => {
        const l = list.get();
        const words = isPath() ? "" : typed().trim().toLowerCase();
        return {
            at: l?.path, search: { text: typed(), placeholder: "Name or path", do: ["folder.find"] },
            title: folderPickerOpen()?.title ?? "Open a project folder", sub: l && short(l.path), error: list.error(), loading: !l && !list.error(), empty: words ? `No folder here matches “${typed().trim()}”.` : "No folders in here.",
            sections: [
                isPath() && { rows: [{ k: "row", id: "to", icon: "arrow.right", label: typed().trim(), mono: true, do: ["folder.go", { path: typed().trim() }] }] },
                !typed().trim() && { rows: [l?.parent && l.parent !== l.path && { k: "row", id: "..", icon: "arrow.up", label: basename(l.parent) || "/", do: ["folder.go", { path: l.parent }] }, naming() !== undefined && { k: "field", id: "name", mono: true, label: "New folder", value: "", placeholder: "Folder name", do: ["folder.make"] }] },
                !isPath() && { rows: (l?.dirs ?? []).filter((d) => d.toLowerCase().includes(words)).map((d) => ({ k: "row", id: d, icon: "folder", label: d, do: ["folder.go", { path: `${l!.path.replace(/\/$/, "")}/${d}` }] })) },
            ],
            buttons: [{ k: "button", id: "open", label: folderPickerOpen()?.action ?? "Open this folder", tone: "accent", off: !l, busy: list.busy(), do: ["folder.open"] }, { k: "button", id: "new", label: naming() === undefined ? "New folder" : "Don't make one", off: !l, do: ["folder.new"] }],
        };
    };
});

// ---- ArchiveDialog
page<{ seq: number }>("archive", ({ seq }) => {
    const r = archiveRequest();
    if (!r || seq !== r.seq) return () => undefined;
    const w = r.offer.worktree!;
    const { only, remove, busy, error, ignored, removal, explanation } = createArchiveForm(r);
    const keep = `archive.only:${seq}`, drop = `archive.remove:${seq}`;
    act({ [keep]: only, [drop]: remove });
    return () => {
        const shown = removal();
        return {
            title: "Archive this session?", sub: `“${r.title}”`,
            sections: [
                { rows: [{ k: "row", id: "at", label: "Worktree", value: short(w.path).replace(/^.*\/\.claude\/worktrees\//, ""), mono: "value" }, w.branch && { k: "row", id: "branch", label: "Branch, kept", value: w.branch, mono: "value" }] },
                ignoredFiles(ignored()),
                { rows: [note("why", explanation()), note("error", error()?.message, "danger")] },
            ],
            buttons: [
                { k: "button", id: "only", label: "Archive only", tone: "accent", off: !!busy(), busy: busy() === "only", do: [keep] },
                shown && { k: "button", id: "remove", label: shown.label, tone: "danger", off: !!busy(), busy: busy() === "remove", do: [drop, { confirm: shown.confirm, trust: shown.trust }] },
            ],
        };
    };
});

// ---- RewindDialog
let nextRewind = 0;
page<{ id: string }>("rewind", ({ id }) => {
    const form = createRewind(() => id, () => setRewindOpen(false));
    const seq = ++nextRewind;
    const action = (name: string) => `rewind.${name}:${seq}`;
    act({
        [action("pick")]: (p) => form.pick(p.index),
        [action("go")]: async (p) => {
            if (await form.go(p.key, p.planId, p.confirmed)) return { close: 1 };
        },
        [action("undo")]: () => form.undo() ? { close: 1 } : undefined,
    });
    return () => {
        if (form.running()) return { title: "Rewind", sections: [], empty: "Wait for the response to finish, or stop it." };
        const list = form.list();
        const busy = form.busy();
        const undo: PageRow = { k: "button", id: "undo", label: "Undo last restore", off: busy, do: [action("undo")] };
        const last = form.canUndo() && { rows: [undo] };
        if (!list?.length) return {
            title: "Rewind", sections: [last], loading: !list && !form.error(),
            error: form.error(), empty: "Nothing to rewind to yet.",
        };
        const p = form.plan();
        const warnings = form.warnings();
        return {
            title: "Rewind to before",
            sections: [
                { rows: list.map((t) => ({ k: "row", id: String(t.index), label: rewindPrompt(t.text).slice(0, 160), detail: changedLabel(t) || undefined, on: form.chosen() === t.index, off: busy, do: [action("pick"), { index: t.index }] })) },
                form.planning() && { rows: [{ k: "wait", id: "wait", label: "Checking what it changes" }] },
                p && warnings && {
                    title: p.restore.length ? "Files it puts back" : undefined,
                    foot: [p.more ? `and ${p.more} more` : "", warnings.shell].filter(Boolean).join(" ") || undefined,
                    rows: [
                        note("forked", warnings.forked, "warning"),
                        note("refused", warnings.refused, "warning"),
                        note("backends", warnings.backends, "warning"),
                        note("none", warnings.none),
                        ...p.restore.map((r): PageRow => ({ k: "row", id: r.path, label: basename(r.path), detail: r.path.slice(0, -basename(r.path).length) || undefined, mono: true, value: r.outside ? "changed outside" : restoreAction(r.action), tone: r.outside ? "warning" : r.action === "delete" ? "danger" : undefined })),
                        ...p.skipped.map((s) => note(`skip:${s.path}`, `${s.path} ${s.reason}`, "warning")),
                    ],
                },
                last,
            ],
            buttons: rewindChoices.map((choice): PageRow => {
                // Changing the plan retires the old Swift confirmation as well as the action it would send.
                const key = choice.value;
                const sure = choice.code && form.outside() ? confirmRestore : undefined;
                return {
                    k: "button", id: `${key}:${p?.planId ?? ""}`, label: choice.label, tone: key === "both" ? "accent" : undefined,
                    off: !form.allowed(choice), busy, sure, do: [action("go"), { key, planId: p?.planId, confirmed: !!sure }],
                };
            }),
        };
    };
});

// ---- PlanDialogs: read it, save it, or carry it out in a worktree
page<{ id: string; plan?: string; kind?: "view" | "save" | "worktree" }>("plan", ({ id, plan, kind }) => {
    const form = createPlanForm(id, plan);
    const request = planDialog();
    const [pathAck, ackPath] = createSignal(0);
    const [branchAck, ackBranch] = createSignal(0);
    const [baseAck, ackBase] = createSignal(0);
    let live = true;
    onCleanup(() => { live = false; });
    const action = formActions();
    const [now, setNow] = createSignal(kind ?? "view");
    const close = () => { if (request?.sessionId === id && request === planDialog()) setPlanDialog(undefined); };
    const enter = async (next?: string) => {
        if (!next || !form.current()) return;
        await activate(next);
        if (!live || app.activeId !== next) return;
        close();
        return { open: next };
    };
    act({
        [action("plan.show")]: (p) => { if (now() === "view") setNow(p.kind); },
        [action("plan.path")]: (p) => batch(() => { form.setPath(p.text); if (p.edit !== undefined) ackPath(p.edit); }),
        [action("plan.branch")]: (p) => batch(() => { form.setBranch(p.text); ackBranch(p.edit ?? 0); }),
        [action("plan.base")]: (p) => batch(() => { form.setBase(p.text); ackBase(p.edit ?? 0); }),
        [action("plan.mode")]: (p) => form.setMode(p.value),
        [action("plan.save")]: async (p) => {
            if (now() !== "save") return;
            const saved = await form.save(p.replace);
            if (!saved || !form.current()) return;
            close();
            toast(`Saved the plan to ${short(saved)}`, "success");
            return { close: 1 };
        },
        [action("plan.start")]: async (p) => {
            if (now() === "worktree") return enter(await form.start(p.trust, p.resume));
        },
        [action("plan.open")]: () => enter(form.session()),
    });
    return () => {
        const i = form.info();
        if (!i) return { title: "Plan", sections: [], loading: !form.loadError(), error: form.loadError() };
        if (now() === "view")
            return {
                title: i.title, sections: [{ rows: [{ k: "md", id: "plan", md: words({ session: id }, i.plan) } as unknown as PageRow] }, { rows: [note("git", i.notGit)] }],
                buttons: [{ k: "button", id: "tree", label: "Implement in a new worktree…", tone: "accent", off: !i.git, do: [action("plan.show"), { kind: "worktree" }] }, { k: "button", id: "save", label: "Save plan…", do: [action("plan.show"), { kind: "save" }] }],
            };
        const busy = form.busy(), e = form.error();
        if (now() === "save") {
            const replace = form.replace();
            return {
                title: "Save plan", sub: "As a Markdown file",
                sections: [
                    { foot: e?.message ?? (replace ? "That file exists." : undefined), rows: [{ k: "field", id: "path", mono: true, value: form.path(), ack: pathAck(), draft: true, lines: 3, off: busy, tone: e || replace ? "danger" : undefined, do: [action("plan.path")] }] },
                    { rows: [
                        { k: "row", id: "home", label: "Cavvy home", detail: "Never touches the repository", off: busy, do: [action("plan.path"), { text: form.inHome() }] },
                        { k: "row", id: "here", label: "This project", detail: "To commit with it", off: busy, do: [action("plan.path"), { text: form.inProject() }] },
                    ] },
                ],
                buttons: [{ k: "button", id: "save", label: form.saveLabel(), tone: replace ? "danger" : "accent", busy, off: !form.path().trim(), do: [action("plan.save"), { replace }] }],
            };
        }
        if (!i.git) return { title: "Implement in a new worktree", sections: [{ rows: [note("git", i.notGit ?? "Its folder isn't in a Git repository.")] }] };
        const m = form.made();
        const locked = busy || Boolean(m);
        const failed = m?.failed && `Created worktree ${short(m.path)} on ${m.branch}, but ${m.sessionId ? "its session didn't get the plan" : "the session couldn't start"}. ${m.failed.message} The worktree is kept.`;
        return {
            title: "Implement in a new worktree", sub: i.pending ? "This session stops here, still in plan mode." : "A new branch, folder and session for the plan.",
            sections: [
                { title: "Branch name", foot: e?.field === "branch" || e?.field === "location" ? e.message : short(form.target()), rows: [{ k: "field", id: "branch", mono: true, value: form.branch(), ack: branchAck(), draft: true, off: locked, do: [action("plan.branch")] }] },
                { title: "Starts from", foot: e?.field === "base" ? e.message : "Uncommitted changes don't come along.", rows: [{ k: "field", id: "base", mono: true, value: form.base(), ack: baseAck(), placeholder: "HEAD", draft: true, off: locked, do: [action("plan.base")] }] },
                { title: "The new session", rows: IMPLEMENT_MODES.map((x): PageRow => ({ k: "row", id: x, label: MODE_CHOICES[x].label, detail: MODE_CHOICES[x].hint, on: form.mode() === x, off: busy || Boolean(m?.sessionId), do: [action("plan.mode"), { value: x }] })) },
                { rows: [note("failed", failed, "danger"), note("error", e?.field === "general" && e.message, "danger"), note("trust", form.trustNote())] },
            ],
            buttons: [
                m?.sessionId ? { k: "button", id: "open", label: "Open the session", tone: "accent", do: [action("plan.open")] }
                : { k: "button", id: "go", label: form.startLabel(), tone: "accent", busy, off: !form.branch().trim(), do: [action("plan.start"), { trust: form.trust(), resume: m?.path }] },
            ],
        };
    };
});

// ---- Snooze
page<{ id: string }>("snooze", ({ id }) => {
    const action = formActions();
    const [choices, setChoices] = createSignal(snoozeChoices(Date.now()));
    const [at, setAt] = createSignal(choices()[0]!.at);
    const [busy, setBusy] = createSignal(false);
    let closed = false;
    onCleanup(() => { closed = true; });
    act({
        [action("snooze.at")](p) {
            if (!busy() && !snoozeProblem(id) && isSnoozeTime(p.value)) setAt(p.value);
        },
        async [action("snooze.save")](p) {
            if (busy() || snoozeProblem(id)) return;
            // The last date edit can reach the core before its new button reaches Swift.
            const chosen = p.custom ? at() : choices().find((c) => c.at === p.at)?.at;
            if (chosen === undefined || chosen !== p.at) return;
            if (customProblem(chosen, Date.now())) {
                setChoices(snoozeChoices(Date.now()));
                return;
            }
            setBusy(true);
            const saved = await snoozeSessions([id], chosen);
            if (closed) return;
            if (saved) return { close: 1 };
            setBusy(false);
        },
    });
    return () => {
        const blocked = snoozeProblem(id);
        const off = busy() || !!blocked;
        const wrong = blocked ?? customProblem(at(), Date.now());
        return {
            title: "Snooze until",
            sections: [
                { rows: choices().map((c): PageRow => ({ k: "row", id: c.label, label: c.label, value: c.hint, off, do: [action("snooze.save"), { at: c.at }] })) },
                { title: "Another time", foot: wrong, rows: [{ k: "date", id: "at", pct: at(), off, do: [action("snooze.at")] }] },
            ],
            buttons: [{ k: "button", id: "go", label: "Snooze", tone: "accent", off: busy() || !!wrong, do: [action("snooze.save"), { custom: true, at: at() }] }],
        };
    };
});
