// The window's dialogs as pages (views/sheets.ts says which is up): what each shows and what its buttons do, as the
// component of the same name in gui/src/components has it.

import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { IMPLEMENT_MODES, type ImplementMode, type ImplementPlanResult, type PlanInfo, type RewindPlanInfo } from "@shared/protocol";
import { MODE_CHOICES } from "../../../../gui/src/components/PlanDialogs";
import { errorOf, type FormError } from "../../../../gui/src/components/WorktreeDialogs";
import { basename, plural } from "@words/format";
import { RpcError } from "../../../../gui/src/lib/rpc";
import { customProblem, snoozeChoices } from "../../../../gui/src/lib/snooze";
import { archivedWithWorktree, trustAndContinue } from "../../../../gui/src/state/actions";
import { undoRestore } from "../../../../gui/src/state/rewind-undo";
import { activate } from "../../../../gui/src/state/navigation";
import { connFor } from "../../../../gui/src/state/machines";
import { handleFor } from "../../../../gui/src/state/handles";
import { reportError, toast } from "../../../../gui/src/state/toasts";
import { rpc, rpcFor, sameMachine, setTrustRequest, trustRequest } from "../../../../gui/src/state/app";
import { archiveRequest, folderPickerOpen, rewindTarget, setArchiveRequest, setFolderPickerOpen, setPlanDialog, setRewindOpen } from "../../../../gui/src/state/ui";
import { act } from "../act";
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
page("archive", () => {
    const r = archiveRequest();
    const [busy, setBusy] = createSignal<"only" | "remove">();
    const [error, setError] = createSignal<FormError>();
    const [ignored, setIgnored] = createSignal<{ names: string[]; total: number; confirm: string }>();
    const run = async (how: "only" | "remove", trust?: string) => {
        if (!r || busy()) return;
        setBusy(how);
        setError(undefined);
        try {
            if (how === "only") {
                await rpc.call("session.archive", { id: r.id, archived: true });
                setArchiveRequest(undefined);
                return archivedWithWorktree(r.id, { archived: true, removed: false, kept: r.offer.reason ?? "you chose Archive only." });
            }
            if (trust) await rpcFor(r.id).call("projects.trust", { path: trust, trust: true });
            const out = await rpc.call("session.archive", { id: r.id, archived: true, removeWorktree: true, deleteIgnored: ignored()?.confirm });
            if (!out) return;
            if (!out.archived) return void setIgnored({ names: out.ignored, total: out.total, confirm: out.confirm });
            setArchiveRequest(undefined);
            archivedWithWorktree(r.id, out);
        } catch (e) {
            setError(errorOf(e));
        } finally {
            setBusy(undefined);
        }
    };
    act({ "archive.only": () => run("only"), "archive.remove": (p) => run("remove", p.trust) });
    return () => {
        if (!r) return undefined;
        const w = r.offer.worktree!;
        return {
            title: "Archive this session?", sub: `“${r.title}”`,
            sections: [
                { rows: [{ k: "row", id: "at", label: "Worktree", value: short(w.path).replace(/^.*\/\.claude\/worktrees\//, ""), mono: "value" }, w.branch && { k: "row", id: "branch", label: "Branch, kept", value: w.branch, mono: "value" }] },
                ignoredFiles(ignored()),
                { rows: [note("why", r.offer.removable ? !ignored() && "Removing the worktree can't be undone; one with uncommitted changes is kept." : r.offer.reason), note("error", error()?.message, "danger")] },
            ],
            buttons: [
                { k: "button", id: "only", label: "Archive only", tone: "accent", busy: busy() === "only", do: ["archive.only"] },
                r.offer.removable && (error()?.code === "needs_trust" ? { k: "button", id: "remove", label: "Trust and remove", tone: "danger", busy: busy() === "remove", do: ["archive.remove", { trust: error()!.folder ?? w.path }] } : { k: "button", id: "remove", label: ignored() ? "Delete them and remove" : "Archive and remove worktree", tone: "danger", busy: busy() === "remove", do: ["archive.remove"] }),
            ],
        };
    };
});

// ---- RewindDialog
page<{ id: string }>("rewind", ({ id }) => {
    const [chosen, setChosen] = createSignal<number | undefined>(rewindTarget.get());
    rewindTarget.set(undefined);
    const [plan, setPlan] = createSignal<RewindPlanInfo>();
    const [busy, setBusy] = createSignal(false);
    const running = createMemo(() => { const s = handleFor(id)?.view.state; return Boolean(s?.busy && !s.activity?.idle); });
    const targets = asked(() => (running() ? undefined : rpc.call("session.rewindTargets", { id })));
    const canUndo = asked(() => (running() ? undefined : rpc.call("session.rewindCanUndo", { id }).catch(() => false)));
    // The user's here: the session doesn't compact while idle under it.
    void rpc.call("session.draft", { id, present: true, dialog: true }).catch(() => undefined);
    onCleanup(() => void rpc.call("session.draft", { id, present: false, dialog: true }).catch(() => undefined));
    createEffect(on(() => connFor(id), (c, was) => was === "open" && c !== "open" && setRewindOpen(false)));
    createEffect(on(running, (now, was) => { if (was && !now) void targets.again(), void canUndo.again(); }));
    createEffect(
        on([chosen, running], ([index, wait]) => {
            let mine = true;
            onCleanup(() => (mine = false));
            setPlan(undefined);
            if (index === undefined || wait) return;
            rpc.call("session.rewindPlan", { id, index }).then((v) => mine && setPlan(v), (e) => mine && (reportError(e), setChosen(undefined)));
        }),
    );
    const go = async (code: boolean, conversation: boolean) => {
        const p = plan();
        if (!p || busy()) return;
        setBusy(true);
        try {
            const r = await rpc.call("session.rewind", { id, index: p.index, planId: p.planId, code, conversation });
            const whole = conversation && !r.failed.length;
            if (whole) handleFor(id)?.setDraft({ text: r.text, images: r.images, files: r.files });
            for (const f of r.failed) toast(`Couldn't restore ${f.path}: ${f.error}`, "error");
            const undo = r.undo;
            // Nothing came back: what failed was said.
            if (whole || r.restored.length) toast(code && r.restored.length ? `Restored ${plural(r.restored.length, "file")}${whole ? " and the conversation" : ""}` : "Rewound the conversation", "success", undo ? { label: whole ? "Undo files" : "Undo", run: () => undoRestore(id, undo) } : undefined);
            setRewindOpen(false);
            return { close: 1 };
        } catch (e) {
            reportError(e);
        } finally {
            setBusy(false);
        }
    };
    act({
        "rewind.pick": (p) => void setChosen(p.index),
        "rewind.go": (p) => go(p.code, p.conversation),
        "rewind.undo": () => (setRewindOpen(false), undoRestore(id)),
    });
    return () => {
        if (running()) return { title: "Rewind", sections: [], empty: "Wait for the response to finish, or stop it." };
        const list = targets.get();
        if (!list) return { title: "Rewind", sections: [], loading: !targets.error(), error: targets.error() };
        if (!list.length) return { title: "Rewind", sections: [], empty: "Nothing to rewind to yet." };
        const p = plan();
        const outside = p?.restore.some((r) => r.outside);
        const sure = outside ? { title: "Lose edits made outside Cavvy?", text: "Restoring files marked “changed outside” loses the edits made to them since.", yes: "Restore anyway" } : undefined;
        const names = (l: string[]) => l.map((b) => (b === "claude-code" ? "Claude Code" : b === "codex" ? "Codex" : b)).join(" and ");
        return {
            title: "Rewind to before",
            sections: [
                { rows: list.map((t) => ({ k: "row", id: String(t.index), label: t.text.replace(/\s+/g, " ").trim().slice(0, 160) || "(empty prompt)", detail: t.files ? plural(t.files, "changed file") : undefined, on: chosen() === t.index, do: ["rewind.pick", { index: t.index }] })) },
                chosen() !== undefined && !p && { rows: [{ k: "wait", id: "wait", label: "Checking what it changes" }] },
                p && {
                    title: p.restore.length ? "Files it puts back" : undefined,
                    foot: [p.more ? `and ${p.more} more` : "", !p.whole && !p.refused ? "Changes made by shell commands aren't undone." : ""].filter(Boolean).join(" ") || undefined,
                    rows: [
                        note("forked", p.forked && "Files changed before the fork can only be restored in the original session.", "warning"),
                        note("refused", p.refused, "warning"),
                        note("backends", p.backends?.length && !p.whole && !p.refused ? `What ${names(p.backends)} changed in files isn't undone${p.restore.length ? ", except in the files below" : ""}. Use git for that.` : undefined, "warning"),
                        !p.restore.length && !p.refused && note("none", "No file changes to undo."),
                        ...p.restore.map((r): PageRow => ({ k: "row", id: r.path, label: basename(r.path), detail: r.path.slice(0, -basename(r.path).length) || undefined, mono: true, value: r.outside ? "changed outside" : r.action === "delete" ? "Delete" : r.action === "create" ? "Recreate" : "Restore", tone: r.outside ? "warning" : r.action === "delete" ? "danger" : undefined })),
                        ...p.skipped.map((s) => note(`skip:${s.path}`, `${s.path} ${s.reason}`, "warning")),
                    ],
                },
                canUndo.get() === true && { rows: [{ k: "button", id: "undo", label: "Undo last restore", do: ["rewind.undo"] }] },
            ],
            buttons: [
                { k: "button", id: "both", label: "Restore both", tone: "accent", off: !p?.restore.length, busy: busy(), sure, do: ["rewind.go", { code: true, conversation: true }] },
                { k: "button", id: "talk", label: "Conversation only", off: !p, busy: busy(), do: ["rewind.go", { code: false, conversation: true }] },
                { k: "button", id: "code", label: "Code only", off: !p?.restore.length, busy: busy(), sure, do: ["rewind.go", { code: true, conversation: false }] },
            ],
        };
    };
});

// ---- PlanDialogs: read it, save it, or carry it out in a worktree
page<{ id: string; plan?: string; kind?: "view" | "save" | "worktree" }>("plan", ({ id, plan, kind }) => {
    const info = asked(() => rpc.call("session.planInfo", { id, toolId: plan }));
    const [now, setNow] = createSignal(kind ?? "view");
    const [busy, setBusy] = createSignal(false);
    const [error, setError] = createSignal<FormError>();
    const [path, setPath] = createSignal<string>();
    const [exists, setExists] = createSignal<string>();
    const [branch, setBranch] = createSignal<string>();
    const [base, setBase] = createSignal<string>();
    const [mode, setMode] = createSignal<ImplementMode>();
    const [made, setMade] = createSignal<ImplementPlanResult>();
    const at = (i: PlanInfo) => (path() ?? i.savePath).trim();
    const attempt = async (f: () => Promise<unknown>) => {
        if (busy()) return;
        setError(undefined);
        setBusy(true);
        try {
            return await f();
        } catch (e) {
            if (e instanceof RpcError && e.code === "file_exists") setExists(at(info.get()!));
            else setError(errorOf(e));
        } finally {
            setBusy(false);
        }
    };
    act({
        "plan.show": (p) => void setNow(p.kind),
        "plan.path": (p) => (setPath(p.text), setExists(undefined), void setError(undefined)),
        "plan.branch": (p) => void setBranch(p.text),
        "plan.base": (p) => void setBase(p.text),
        "plan.mode": (p) => void setMode(p.value),
        "plan.save": () =>
            attempt(async () => {
                const target = at(info.get()!);
                const r = await rpc.call("session.savePlan", { id, toolId: info.get()!.id, path: target, replace: exists() === target });
                setPlanDialog(undefined);
                toast(`Saved the plan to ${short(r.path)}`, "success");
                return { close: 1 };
            }),
        "plan.start": (p) =>
            attempt(async () => {
                const i = info.get()!;
                const b = (branch() ?? i.git!.branch).trim();
                if (p.trust) await rpcFor(id).call("projects.trust", { path: p.trust, trust: true });
                const before = made();
                const r = await rpc.call("session.implementPlan", { id, toolId: i.id, branch: before?.branch ?? b, base: (base() ?? i.git!.base).trim() || undefined, mode: mode() ?? i.mode, ...(before ? { resume: before.path } : {}) });
                if (r.sessionId) sameMachine(id, r.sessionId);
                if (r.failed || !r.sessionId) return void setMade(r);
                setPlanDialog(undefined);
                toast(`Implementing the plan on ${r.branch}`, "success");
                await activate(r.sessionId);
                return { close: 1, open: r.sessionId };
            }),
    });
    return () => {
        const i = info.get();
        if (!i) return { title: "Plan", sections: [], loading: !info.error(), error: info.error() };
        if (now() === "view")
            return {
                title: i.title, sections: [{ rows: [{ k: "md", id: "plan", md: words({ session: id }, i.plan) } as unknown as PageRow] }, { rows: [note("git", i.notGit)] }],
                buttons: [{ k: "button", id: "tree", label: "Implement in a new worktree…", tone: "accent", off: !i.git, do: ["plan.show", { kind: "worktree" }] }, { k: "button", id: "save", label: "Save plan…", do: ["plan.show", { kind: "save" }] }],
            };
        if (now() === "save") {
            const target = at(i);
            const replacing = exists() !== undefined && exists() === target;
            const name = basename(target) || basename(i.savePath);
            return {
                title: "Save plan", sub: "As a Markdown file",
                sections: [
                    { foot: error()?.message ?? (replacing ? "That file exists." : undefined), rows: [{ k: "field", id: "path", mono: true, value: path() ?? i.savePath, draft: true, lines: 3, tone: error() || replacing ? "danger" : undefined, do: ["plan.path"] }] },
                    { rows: [{ k: "row", id: "home", label: "Cavvy home", detail: "Never touches the repository", do: ["plan.path", { text: i.savePath.replace(/[^/]+$/, name) }] }, { k: "row", id: "here", label: "This project", detail: "To commit with it", do: ["plan.path", { text: `${i.cwd.replace(/\/+$/, "")}/plans/${name}` }] }] },
                ],
                buttons: [{ k: "button", id: "save", label: replacing ? "Replace" : "Save", tone: replacing ? "danger" : "accent", busy: busy(), off: !target, do: ["plan.save"] }],
            };
        }
        if (!i.git) return { title: "Implement in a new worktree", sections: [{ rows: [note("git", i.notGit ?? "Its folder isn't in a Git repository.")] }] };
        const m = made();
        const e = error();
        const trust = e?.code === "needs_trust" ? (e.folder ?? i.cwd) : m?.failed?.code === "needs_trust" ? m.failed.folder : undefined;
        return {
            title: "Implement in a new worktree", sub: i.pending ? "This session stops here, still in plan mode." : "A new branch, folder and session for the plan.",
            sections: [
                { title: "Branch name", foot: e?.field === "branch" || e?.field === "location" ? e.message : undefined, rows: [{ k: "field", id: "branch", mono: true, value: branch() ?? i.git.branch, draft: true, off: Boolean(m), do: ["plan.branch"] }] },
                { title: "Starts from", foot: e?.field === "base" ? e.message : "Uncommitted changes don't come along.", rows: [{ k: "field", id: "base", mono: true, value: base() ?? i.git.base, placeholder: "HEAD", draft: true, off: Boolean(m), do: ["plan.base"] }] },
                { title: "The new session", rows: IMPLEMENT_MODES.map((x): PageRow => ({ k: "row", id: x, label: MODE_CHOICES[x].label, detail: MODE_CHOICES[x].hint, on: (mode() ?? i.mode) === x, do: ["plan.mode", { value: x }] })) },
                { rows: [note("failed", m?.failed && `Created worktree ${short(m.path)} on ${m.branch}, but its session didn't start: ${m.failed.message} The worktree is kept.`, "danger"), note("error", e?.field === "general" && e.message, "danger")] },
            ],
            buttons: [
                m?.sessionId ? { k: "button", id: "open", label: "Open the session", tone: "accent", do: ["plan.open", { id: m.sessionId }], closes: true }
                : { k: "button", id: "go", label: trust ? "Trust and continue" : m ? "Start the session" : "Create and start", tone: "accent", busy: busy(), do: ["plan.start", trust ? { trust } : {}] },
            ],
        };
    };
});
act({ "plan.open": (p) => (setPlanDialog(undefined), activate(p.id)) });

// ---- Snooze
page<{ id: string }>("snooze", ({ id }) => {
    const [at, setAt] = createSignal<number | undefined>(Date.now() + 3_600_000);
    act({ "snooze.at": (p) => void setAt(p.value) });
    return () => ({
        title: "Snooze until",
        sections: [
            { rows: snoozeChoices(Date.now()).map((c) => ({ k: "row", id: c.label, label: c.label, value: c.hint, do: ["snooze", { id, at: c.at }], closes: true })) },
            { title: "Another time", foot: customProblem(at(), Date.now()), rows: [{ k: "date", id: "at", pct: at(), do: ["snooze.at"] } as unknown as PageRow] },
        ],
        buttons: [{ k: "button", id: "go", label: "Snooze", tone: "accent", off: Boolean(customProblem(at(), Date.now())), do: ["snooze", { id, at: at() }], closes: true }],
    });
});
