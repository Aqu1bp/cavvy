// The session in the terminal: resume, fork, export, its goal, queue, schedules and background work, and what it used.

import { effortFor } from "../config/settings";
import { existsSync, writeFileSync } from "fs";
import { join } from "path";
import { askedHeading, askedText } from "../agent/asked";
import { describeTask } from "../agent/background";
import { estimateTokens } from "../agent/compact";
import { forkSession, forkTargets } from "../agent/fork";
import { GoalController, goalClearedNotice, goalSummary, parseGoalCommand } from "../agent/goal";
import { loadMemory } from "../agent/memory";
import { describeJob, shortTime } from "../agent/schedule";
import { NO_SCHEDULES } from "../agent/schedule-host";
import type { Session } from "../agent/session";
import { findSession, listSessions } from "../agent/session-list";
import { getKey } from "../auth/credentials";
import { findCli } from "../backends/cli";
import { agentCli } from "../backends/defs";
import { clockTime, limitLines, limitPlanTitle } from "../backends/limits";
import { reportedOf } from "../backends/plan-meter";
import { APP_TITLE, APP_VERSION } from "../config/paths";
import { type SettingsScope, settingsPath } from "../config/settings";
import { MODE_INFO } from "../permissions/modes";
import { attachmentsNote } from "../providers/files";
import { formatCost, formatTokens, formatUsd } from "../providers/pricing";
import { getProvider, readVertexConfig, resolveBaseUrl, vertexBaseUrl } from "../providers/registry";
import { continuationGroups, modelRef, textOf } from "../providers/types";
import { forkUiLog } from "../server/history";
import { planLimitKey } from "../server/protocol";
import { toSchema } from "../tools/index";
import { stoppedMonitorNote } from "../tools/monitor";
import { bold, padEnd, termCols, theme, truncate, width } from "../ui/ansi";
import type { App } from "../ui/app";
import { type SelectItem, formatDuration } from "../ui/components";
import { SelectDialog } from "../ui/dialogs";
import type { Draft } from "../ui/editor";
import { MODE_COLOR } from "../ui/mode-colors";
import type { QueuedDraft } from "../ui/queue";
import { displayPath, expandPath } from "../util/files";
import { maskKey, redact } from "../util/redact";
import { ago, confirm, copyToClipboard, heading, kv } from "./shared";

export async function resumeCommand(app: App, args: string) {
    let file: string | undefined;
    if (args) {
        file = findSession(app.cwd, args.trim());
        if (!file) {
            app.notice(`No session matching "${args}" in this project.`, "error");
            return;
        }
    } else {
        const sessions = listSessions(app.cwd, 200).filter((s) => s.id !== app.session.meta.id);
        if (!sessions.length) {
            app.notice("No earlier sessions in this project.");
            return;
        }
        file = (await app.requests.showDialog(
            new SelectDialog<string>({
                title: "Resume a session",
                items: sessions.map((s) => ({ label: truncate(s.title, 70), value: s.file, detail: `${ago(s.updatedAt)} · ${s.messages} msgs`, keywords: s.id })),
                searchable: true,
                maxRows: 14,
            }),
        )) as string | undefined;
        if (!file) return;
    }
    app.resume(file);
}

/** A new session with this conversation so far, switched to; the original stays as it is (/resume goes back). */
export function forkCommand(app: App) {
    const origin = app.session;
    if (!forkTargets(origin.messages).length) return app.notice("Nothing to fork yet.");
    let fork: Session;
    try {
        fork = forkSession(origin, { cut: origin.messages.length, model: app.model && modelRef(app.model) });
    } catch (e) {
        return app.notice(`Couldn't fork the session: ${(e as Error).message}`, "error");
    }
    // Its timeline, for when the app opens it.
    forkUiLog({ file: origin.path, id: origin.meta.id }, { file: fork.path, id: fork.meta.id });
    app.resume(fork);
    // Resume creates a new agent; tell it the current mode, as GUI forks do.
    if (app.mode === "plan") app.agent?.noteModeChange("default", "plan");
    else app.agent?.addReminder(`The permission mode is "${MODE_INFO[app.mode].label}": ${MODE_INFO[app.mode].description}`);
    app.notice(`Forked into "${fork.title}" (${fork.meta.id}). /resume ${origin.meta.id} goes back to the original.`);
}

export function costCommand(app: App) {
    const s = app.session;
    const lines = ["", heading("Session cost")];
    if (!s.usageByModel.size) lines.push(theme.muted("  No API usage yet."));
    for (const [model, { usage, cost, unknown }] of s.usageByModel) {
        lines.push(`  ${bold(model)}`);
        lines.push(
            theme.muted(
                `    input ${formatTokens(usage.inputTokens)} · cache read ${formatTokens(usage.cacheReadTokens ?? 0)} · cache write ${formatTokens(usage.cacheWriteTokens ?? 0)} · output ${formatTokens(usage.outputTokens)}  →  ${unknown && !cost ? "price unknown" : formatCost(cost, unknown)}`,
            ),
        );
    }
    lines.push(kv("Total", bold(formatCost(s.cost, s.costUnknown)), 10), kv("Wall time", formatDuration(Date.now() - s.meta.createdAt), 10));
    if (s.costUnknown) lines.push(theme.subtle("  No price is known for some of the models used, so their usage isn't in the total."));
    lines.push(theme.subtle("  Prices come from each provider's model listing (or OpenRouter's catalog when marked ~); treat them as estimates."));
    for (const l of app.planLimits.values()) {
        // With its plan as the GUI names it ("Claude Code Max"), once this terminal has checked the account.
        const name = limitPlanTitle(l.provider, l.accountId, app.accountPlans.get(planLimitKey(l.provider, l.accountId)));
        lines.push("", heading(`${name} plan limits`));
        for (const line of limitLines(l)) lines.push(`  ${line}`);
        lines.push(theme.subtle(`  As ${name} reported them at ${clockTime(reportedOf(l, Date.now()))}.`));
    }
    app.print(lines);
}

/**
 * /tasks: the session's background work (src/agent/background.ts): tasks delegated to other models, an agent
 * CLI's background sub-agents, shells and monitors, and Cavvy's own background shells. /tasks stop
 * <id|all> stops them; Esc doesn't (#228).
 */
export async function tasksCommand(app: App, args: string) {
    const agent = app.agent;
    const [verb, id] = args.trim().split(/\s+/);
    if (verb === "stop") {
        const running = (agent?.backgroundTasks() ?? []).filter((t) => t.status === "running");
        if (!id || id === "all") {
            // None listed yet: a background Task still being set up doesn't start either (Agent.stopBackground).
            if (!running.length) {
                await agent?.stopBackground();
                return app.notice("No background tasks are running.");
            }
        } else if (!running.some((t) => t.id === id)) return app.notice(`No running background task ${id}. /tasks lists them.`, "error");
        // The user's own stop: the ends of those it stops aren't announced.
        const stop = async () => (await agent?.stopBackground(!id || id === "all" ? undefined : [id])) ?? {};
        const bg = app.toolState.background;
        const results = bg ? await bg.userStop(!id || id === "all" ? running.map((t) => t.id) : [id], stop) : await stop();
        const ok = Object.values(results).filter((r) => r === "stopped").length;
        const ended = Object.entries(results).filter(([, r]) => r === "ended");
        const bad = Object.entries(results).filter(([, r]) => r !== "stopped" && r !== "ended");
        if (ok) app.notice(`Stopping ${ok} background task${ok === 1 ? "" : "s"}.`);
        // Ended on its own before the stop could: it keeps its own outcome (and its notice).
        for (const [t] of ended) app.notice(`${t} had already ended.`);
        for (const [t, r] of bad) app.notice(`Couldn't stop ${t}: ${r === "not_stoppable" ? "it can't be stopped on its own" : r === "timeout" ? "it didn't confirm in time" : r === "failed" ? "the CLI refused" : "no such task"}.`, "warn");
        return;
    }
    if (verb === "restart") {
        if (!(await agent?.restartBackend())) return app.notice("This session has no agent CLI process to restart.", "error");
        return app.notice("Restarted the agent CLI's process. What it ran in the background was stopped.");
    }
    if (verb) return app.notice("Usage: /tasks, or /tasks stop <task-id|all>, or /tasks restart", "error");
    const delegated = agent?.delegatedTasks ?? [];
    const others = (agent?.backgroundTasks() ?? []).filter((t) => !delegated.some((d) => d.id === t.id));
    if (!delegated.length && !others.length) return app.notice("No background tasks in this session. Sub-agents run in the background when the model asks (Task with run_in_background) or their definition says background: true; Claude Code and Codex can hand tasks to other providers' models, and run sub-agents and commands in the background.");
    const lines = [""];
    if (delegated.length) {
        lines.push(heading("Background and delegated tasks"));
        for (const t of delegated) {
            const r = t.result;
            const state = t.status === "running" ? theme.warning(`running ${formatDuration(Date.now() - t.startedAt)}`) : t.status === "done" ? theme.success("done") : t.status === "failed" ? theme.error("failed") : theme.muted("stopped");
            const spend = r ? theme.muted(` · ${formatTokens(r.tokens)} tokens${r.cost ? ` · ${formatUsd(r.cost)}` : ""} · ${formatDuration(r.durationMs)}`) : "";
            lines.push(`  ${bold(t.id)}  ${truncate(t.description, 50)}  ${theme.muted(`${t.agent} on ${t.model}${t.effort ? `, ${t.effort} effort` : ""}`)}  ${state}${spend}`);
        }
    }
    const shown = others.filter((t) => t.status === "running").slice(-20);
    if (shown.length) {
        lines.push(heading("Running in the background"));
        for (const t of shown) {
            const by = getProvider(t.provider)?.name ?? (t.provider === "cavvy" ? "" : t.provider);
            lines.push(`  ${bold(t.id)}  ${truncate(describeTask(t), 60)}  ${theme.muted(by)}  ${theme.warning(`running ${formatDuration(Date.now() - t.startedAt)}`)}${t.stoppable ? "" : theme.muted(" · can't be stopped on its own")}`);
        }
    }
    if ((agent?.backgroundTasks() ?? []).some((t) => t.status === "running")) lines.push(theme.subtle("  /tasks stop all stops them all; /tasks stop <id> stops one. Esc stops only the current turn."));
    app.print(lines);
}

export async function statusCommand(app: App) {
    const m = app.model;
    const def = m ? getProvider(m.provider) : undefined;
    const vertex = def?.auth === "gcloud" ? readVertexConfig() : undefined;
    const key = def?.requiresKey && !def.auth ? await getKey(def.id) : undefined;
    const servers = [...app.mcp.servers.values()];
    const memory = loadMemory(app.cwd);
    const lines = [
        "",
        heading(`${APP_TITLE} v${APP_VERSION}`),
        kv("Session", `${app.session.meta.id}${app.session.title ? ` · ${app.session.title}` : ""}`),
        kv("Directory", displayPath(app.cwd, process.env.HOME ?? "/") + (app.init.trusted ? "" : theme.warning(" (not trusted: project config ignored)"))),
        ...(app.settings.permissions?.additionalDirectories ?? []).map((d) => kv("", theme.muted(`+ ${d}`))),
        kv("Model", m ? `${m.name ?? m.id} ${theme.muted(`(${modelRef(m)})`)}` : theme.warning("none — run /login")),
        kv("Provider", def ? `${def.name} · ${def.auth === "cli" ? (findCli(def.id, agentCli(def.id)!.cli) ?? theme.warning("CLI not found")) : vertex ? vertexBaseUrl(vertex) : resolveBaseUrl(def)}` : "—"),
        def?.auth === "cli"
            ? kv("Credentials", `${def.name}'s own sign-in ${theme.muted(`(${APP_TITLE} never sees it)`)}`)
            : vertex
            ? kv("Credentials", `gcloud token for ${vertex.account} ${theme.muted(`· billed to project ${vertex.project}`)}`)
            : kv("API key", key ? `${maskKey(key.value)} ${theme.muted(`from ${key.source === "env" ? `$${key.envVar}` : key.source}`)}` : def?.requiresKey === false ? theme.muted("not needed") : "—"),
        kv("Context window", m?.contextWindow ? formatTokens(m.contextWindow) : theme.muted("unknown")),
        kv("Fast mode", m?.supportsFastMode ? ((app.session.fastMode ?? app.settings.fastMode) ? "on (higher usage/cost)" : "off") : "not supported"),
        kv("Effort", effortFor(m, app.settings.effort) ?? theme.muted("model default")),
        kv("Thinking text", app.settings.showThinking ? "shown" : theme.muted("hidden (summaries only)")),
        kv("Permission mode", MODE_COLOR[app.mode](MODE_INFO[app.mode].label)),
        kv("MCP servers", servers.length ? servers.map((s) => `${s.name} ${s.status === "connected" ? theme.success("✔") : s.status === "failed" ? theme.error("✘") : theme.muted(s.status)}`).join(", ") : theme.muted("none")),
        kv("Memory files", memory.length ? memory.map((f) => displayPath(f.path, app.cwd)).join(", ") : theme.muted("none (/init creates CAVVY.md)")),
        kv("Settings", (["user", "project", "local"] as SettingsScope[]).filter((s) => existsSync(settingsPath(s, app.cwd))).map((s) => displayPath(settingsPath(s, app.cwd), app.cwd)).join(", ") || theme.muted("defaults")),
        kv("Cost so far", formatCost(app.session.cost, app.session.costUnknown)),
    ];
    app.print(lines);
}

export function contextCommand(app: App) {
    const m = app.model;
    const win = m?.contextWindow;
    const sys = Math.ceil((app.agent?.systemPrompt() ?? app.session.meta.system ?? "").length / 3.5);
    const tools = Math.ceil(JSON.stringify(app.tools().map(toSchema)).length / 3.5);
    const msgs = estimateTokens(app.session.messages);
    const measured = app.agent?.context.contextTokens ?? 0;
    const total = measured || sys + tools + msgs;
    const lines = ["", heading("Context usage")];
    // Measured to where it compacts, as the footer is.
    const at = app.compactAt();
    const full = win && Math.min(at || win, win);
    if (full) {
        const scale = Math.max(full, total);
        const W = Math.min(50, termCols() - 20);
        const cell = (n: number) => Math.round((n / scale) * W);
        const parts = [
            { n: sys, c: theme.accent, label: "System prompt" },
            { n: tools, c: theme.info, label: "Tool definitions" },
            { n: Math.max(0, total - sys - tools), c: theme.success, label: "Messages" },
        ];
        let bar = "";
        for (const p of parts) bar += p.c("█".repeat(cell(p.n)));
        bar += theme.subtle("░".repeat(Math.max(0, W - width(bar))));
        lines.push(`  ${bar}  ${bold(`${Math.round(Math.min(1, total / full) * 100)}%`)} ${theme.muted(`of ${formatTokens(full)}`)}`);
        for (const p of parts) lines.push(`  ${p.c("█")} ${padEnd(p.label, 18)}${formatTokens(p.n)}`);
        const cli = agentCli(m.provider);
        // An agent CLI compacts by itself, whatever Cavvy's setting says: where, when that's known.
        const auto = at !== undefined ? `Auto-compact at ~${formatTokens(at)}` : cli ? undefined : "Auto-compact off";
        const now = cli?.caps.compact === "none" ? undefined : "/compact to summarize now";
        if (auto || now) lines.push(theme.muted(`  ${[auto, now].filter(Boolean).join(" · ")}`));
        const due = app.idleCompact.due;
        if (due !== undefined) lines.push(theme.muted(`  Left idle, it compacts in ${Math.max(1, Math.ceil((due - Date.now()) / 60_000))}m, before the prompt cache expires`));
    } else lines.push(kv("Estimated", formatTokens(total)), theme.muted("  (this model's context window is unknown)"));
    if (!measured) lines.push(theme.subtle("  Estimates (≈3.5 chars/token) until the first response reports real usage."));
    if (!app.session.meta.system) lines.push(theme.subtle("  The system prompt is built when you send the first message."));
    app.print(lines);
}

export async function exportCommand(app: App, args: string) {
    const out: string[] = [`# ${APP_TITLE} session ${app.session.meta.id}`, "", `- Directory: ${app.cwd}`, `- Model: ${app.session.model ?? "?"}`, `- Exported: ${new Date().toISOString()}`, ""];
    for (const group of continuationGroups(app.session.messages)) {
        const msg = group[0]!;
        if (msg.role === "user") {
            const kind = msg.meta?.kind ?? "prompt";
            if (kind === "tool_results") {
                for (const p of msg.content) if (p.type === "tool_result") out.push(`<details><summary>Result: ${p.toolName}${p.isError ? " (error)" : ""}</summary>`, "", "```", truncate(typeof p.content === "string" ? p.content : "", 4000), "```", "</details>", "");
                continue;
            }
            const asked = askedText(msg);
            const t = asked ?? (msg.meta?.display ?? textOf(msg)).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
            const note = attachmentsNote(msg.content);
            if (t || note) out.push(asked !== undefined ? `## ${askedHeading(msg)}` : kind === "summary" ? "## Summary of earlier conversation" : "## User", "", ...(t ? [t] : []), ...(note ? [`*${note}*`] : []), "");
        } else {
            const t = group.map(textOf).join("").trim();
            if (t) out.push("## Assistant", "", t, "");
            for (const part of group) for (const p of part.content) if (p.type === "tool_call") out.push(`**${p.name}** \`${truncate(JSON.stringify(p.input), 300)}\``, "");
        }
    }
    const text = redact(out.join("\n"));
    if (args.trim() === "--copy" || args.trim() === "clipboard") {
        app.notice(`Copied the conversation to the ${await copyToClipboard(text)}.`);
        return;
    }
    let file = args.trim() ? expandPath(args.trim(), app.cwd) : join(app.cwd, `cavvy-${app.session.meta.id}.md`);
    if (existsSync(file) && !(await confirm(app, `Overwrite ${displayPath(file, app.cwd)}?`))) return;
    writeFileSync(file, text);
    app.notice(`Exported the conversation to ${displayPath(file, app.cwd)}`);
}

/**
 * The messages sent while a turn runs. Enter sends the selected one now (it steers the turn
 * instead of waiting for its end); shift or alt with ↑↓ moves it; e takes it back to edit;
 * x or delete removes it. The list stays open until esc, or the queue empties.
 */
export async function queueCommand(app: App) {
    if (!app.queue.queueEntries().length) return app.notice("Nothing is queued. Messages you send while a turn runs wait here.");
    const items = () =>
        app.queue.queueEntries().map((q): SelectItem<QueuedDraft> => ({
            label: truncate(q.text.replace(/\s+/g, " ") || "(images)", 70),
            value: q.draft,
            detail: q.steering ? theme.accent("next step") : theme.muted("after this turn"),
            description: q.steering || q.canSteer ? undefined : app.backendSteers() ? "images and commands can't join a running turn" : "this model can't take messages mid-turn",
        }));
    const hint = "enter send now · shift+↑↓ move · e edit · x remove · esc close";
    const d = new SelectDialog<QueuedDraft>({
        title: "Queued messages",
        header: [theme.muted("Next step: joins the running turn. After this turn: runs once it ends.")],
        items: items(),
        numbers: false,
        hint,
        onExtraKey: (k, dlg) => {
            const cur = dlg.list.current()?.value;
            const refresh = (select?: QueuedDraft) => {
                const next = items();
                if (!next.length) return dlg.choose(undefined);
                dlg.list.items = next;
                dlg.list.index = Math.max(0, select ? next.findIndex((i) => i.value === select) : Math.min(dlg.list.index, next.length - 1));
                app.renderLive();
            };
            const gone = () => {
                dlg.header[0] = theme.warning("That one has already been sent.");
                refresh();
            };
            if (!cur) return k.name === "enter";
            if (k.name === "enter") {
                const r = app.queue.sendQueuedNow(cur);
                if (r === "gone") gone();
                else if (r === "cant") dlg.header[0] = theme.warning("Images and commands can't join a running turn: it runs after it.");
                else {
                    dlg.header[0] = theme.muted("Sent: it joins the turn at its next step.");
                    refresh(cur);
                }
                return true;
            }
            if ((k.name === "up" || k.name === "down") && (k.shift || k.meta)) {
                const i = app.queue.queueEntries().findIndex((q) => q.draft === cur);
                if (i < 0) gone();
                else if (app.queue.moveQueued(cur, i + (k.name === "up" ? -1 : 1))) refresh(cur);
                return true;
            }
            const text = k.name === "text" ? k.text : undefined;
            if (text === "e" || text === "x" || k.name === "delete" || k.name === "backspace") {
                if (!app.queue.takeOutQueued(cur, text === "e")) gone();
                else if (text === "e") dlg.choose(undefined);
                else refresh();
                return true;
            }
            return false;
        },
    });
    await app.requests.showDialog(d);
}

export async function stashCommand(app: App) {
    if (!app.editor.stashes.length) return app.notice(`Nothing is stashed. ${app.keyboard.keys.label("chat:stash") ?? "The stash key"} puts the prompt away, for later.`);
    const items = () => app.editor.stashes.map((text, i): SelectItem<number> => ({ label: truncate(text || "(images)", 70), value: i }));
    const d = new SelectDialog<number>({
        title: "Stashed prompts",
        items: items(),
        numbers: false,
        hint: "enter bring back · x remove · esc close",
        onExtraKey: (k, dlg) => {
            const cur = dlg.list.current()?.value;
            if (cur === undefined || !(k.name === "delete" || k.name === "backspace" || (k.name === "text" && k.text === "x"))) return false;
            app.editor.dropStash(cur);
            const next = items();
            if (!next.length) return dlg.choose(undefined), true;
            dlg.list.items = next;
            dlg.list.index = Math.min(dlg.list.index, next.length - 1);
            app.renderLive();
            return true;
        },
    });
    const picked = await app.requests.showDialog(d);
    if (typeof picked === "number") app.keyboard.takeStash(picked);
    app.renderLive();
}

export async function bashesCommand(app: App) {
    const shells = [...app.toolState.shells.values()];
    if (!shells.length) {
        app.notice("No background shells or monitors.");
        return;
    }
    const pick = (await app.requests.showDialog(
        new SelectDialog<string>({
            title: "Background shells and monitors",
            items: shells.map((s) => ({
                label: s.monitor ? `Monitor · ${truncate(redact(s.monitor.description), 50)}` : truncate(s.command, 60),
                value: s.id,
                description: s.exitCode === null ? theme.success(s.monitor ? "watching" : "running") : theme.muted(`exited ${s.exitCode}`),
                detail: s.monitor && s.exitCode === null ? `${s.monitor.events} event${s.monitor.events === 1 ? "" : "s"} · ${formatDuration(Math.max(0, s.monitor.expiresAt - Date.now()))} left` : formatDuration(Date.now() - s.startedAt),
            })),
            numbers: true,
        }),
    )) as string | undefined;
    if (!pick) return;
    const sh = app.toolState.shells.get(pick);
    if (!sh) return;
    const tail = redact(sh.output).split("\n").slice(-20);
    app.print(["", heading(`${sh.id}: ${truncate(sh.monitor ? redact(sh.monitor.description) : sh.command, 80)}`), ...tail.map((l) => theme.muted("  " + l))]);
    if (sh.exitCode === null && (await confirm(app, `Stop ${sh.id}?`))) {
        if (sh.monitor) app.agent?.addReminder(stoppedMonitorNote(sh));
        const how = await sh.kill();
        app.toolState.shells.delete(sh.id);
        app.notice(how === "killed" ? `Stopped ${sh.id} (it ignored SIGTERM, so it was force-killed)` : `Stopped ${sh.id}`);
    }
}

/** /loop [interval] <prompt>, /loop stop, /loop (what's looping). */
export function loopCommand(app: App, args: string) {
    const r = app.schedules.loop(args);
    app.notice(r.text, r.level ?? "info");
}

type ScheduleAction = { do: "pause" | "run" | "delete"; id: string; index: number };

/** /schedules: this session's schedules, to pause, resume, run now or delete. With arguments, does one of those. */
export async function schedulesCommand(app: App, args: string) {
    const direct = app.schedules.manage(args);
    if (direct) return app.notice(direct.text, direct.level ?? "info");
    let index = 0;
    while (true) {
        const jobs = app.schedules.scheduler.list();
        if (!jobs.length) {
            app.notice(NO_SCHEDULES);
            return;
        }
        const now = Date.now();
        const dialog = new SelectDialog<ScheduleAction>({
            title: "Schedules",
            header: [theme.muted("They run in this session while it's idle. Recurring ones stop after 7 days.")],
            items: jobs.map((j, i) => ({
                label: truncate(j.prompt.replace(/\s+/g, " "), 48),
                value: { do: "pause", id: j.id, index: i },
                description: describeJob(j) + (j.durable ? theme.subtle(" · saved") : ""),
                detail: j.paused ? theme.warning("paused") : j.due ? theme.accent("due") : j.nextAt ? `next ${shortTime(j.nextAt, now)}` : "",
            })),
            initial: Math.min(index, jobs.length - 1),
            numbers: false,
            hint: "enter pause or resume · r run now · d delete · esc close",
            onExtraKey: (k, d) => {
                const cur = d.list.current();
                if (!cur) return false;
                const i = jobs.findIndex((j) => j.id === cur.value.id);
                if (k.name === "text" && k.text === " ") return (d.choose({ do: "pause", id: cur.value.id, index: i }), true);
                if (k.name === "text" && (k.text === "r" || k.text === "R")) return (d.choose({ do: "run", id: cur.value.id, index: i }), true);
                if ((k.name === "text" && (k.text === "d" || k.text === "D")) || k.name === "delete") return (d.choose({ do: "delete", id: cur.value.id, index: i }), true);
                return false;
            },
        });
        const pick = (await app.requests.showDialog(dialog)) as ScheduleAction | undefined;
        if (!pick) return;
        index = pick.index;
        const job = jobs.find((j) => j.id === pick.id);
        if (!job) continue;
        const verb = pick.do === "pause" ? (job.paused ? "resume" : "pause") : pick.do;
        const r = app.schedules.manage(`${verb} ${job.id}`);
        if (r) app.notice(r.text, r.level ?? "info");
        // Running one closes the list: its turn starts.
        if (pick.do === "run") return;
    }
}

/** /goal: set, show, pause, resume or clear the session's goal (src/agent/goal.ts). */
export async function goalCommand(app: App, args: string, draft?: Draft) {
    const goal = app.goals.goal;
    if (!goal) return app.notice("No session yet.", "error");
    const c = parseGoalCommand(args);
    if (c.kind !== "set") app.print(["", theme.muted(`> /goal${args.trim() ? " " + args.trim() : ""}`)]);
    if (draft?.attachments.size && c.kind !== "set") {
        app.editor.restore([draft]);
        return app.notice("Only /goal <condition> takes images.", "warn");
    }
    switch (c.kind) {
        case "invalid":
            return app.notice(c.message, "error");
        case "status":
            return app.print(() => goalStatusLines(goal));
        case "clear": {
            const was = goal.clear();
            // A new goal sent mid-turn waits in the queue: cleared with it, not set after.
            return app.notice(goalClearedNotice(was, app.goals.dropQueuedGoals()));
        }
        case "pause":
            if (!goal.active) return app.notice("No goal set");
            goal.pause("Paused with /goal pause. /goal resume continues it.");
            return app.notice(app.busy ? "Goal paused: the current turn finishes, then it waits for you. /goal resume continues it." : "Goal paused. /goal resume continues it.");
        case "resume":
            if (!goal.active) return app.notice("No goal set. /goal <condition> sets one.");
            goal.resume();
            if (app.busy) app.notice("Goal resumed: it's checked when the current turn ends.");
            return;
        case "set": {
            if (!app.agent) return app.notice("No model is selected. Pick one with /model (or add an API key with /login).", "error");
            const { prompt, display } = goal.set(c.condition);
            if (!app.goals.helperAnswers()) app.notice(`No model besides ${app.model?.name ?? "this one"} can check the goal, so it reports for itself each turn. Set smallModel (/config) to another provider's model for an independent check.`, "info");
            await app.startTurn(prompt, { display, kind: "command", draft, goal: true });
            return;
        }
    }
}

export function goalStatusLines(goal: GoalController): string[] {
    const v = goal.view();
    if (!v) {
        const last = goal.last;
        if (last && last.result !== "cleared") {
            return ["", heading(last.result === "met" ? "Goal achieved" : "Goal stopped (judged impossible)"), kv("Condition", last.condition), kv("Took", goalSummary(last.turns, last.ms, last.tokens)), ...(last.reason ? [kv("Reason", last.reason)] : []), ""];
        }
        return ["", "No goal set.", theme.muted("  /goal <condition> keeps working, turn after turn, until the condition holds. A check after each turn decides."), theme.muted("  Example: /goal all tests in test/auth pass and the linter is clean"), ""];
    }
    const state = { active: "active", checking: "checking…", waiting: "waiting", paused: "paused" }[v.state];
    return [
        "",
        heading("Goal"),
        kv("Condition", v.condition),
        kv("State", v.note ? `${state} · ${v.note}` : state),
        kv("Running", `${formatDuration(Date.now() - v.since)}${v.tokens ? ` · ${formatTokens(v.tokens)} tokens` : ""}`),
        kv("Turns checked", String(v.turns)),
        kv("Checked by", v.judge === "model" ? "a separate model, after each turn" : "the working model's own report (no other model can answer one-off requests)"),
        ...(v.lastReason ? [kv("Last check", v.lastReason)] : []),
        theme.muted("  /goal clear removes it · /goal pause · /goal resume"),
        "",
    ];
}
