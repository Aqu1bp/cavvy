// Every MCP server of the session's folder, from settings and .mcp.json:
// status, tools, where it comes from, and what can be done with it. A
// project server that asks for approval shows a card with exactly what will
// run (the server reads .mcp.json again, and approves only what the card
// showed). Statuses follow the session's state live.

import { createEffect, createMemo, For, Match, on, Show, Switch, type JSX } from "solid-js";
import { offers, transportName, type mcpChoices } from "../../../src/mcp/presentation";
import { ChevronRight } from "lucide-solid";
import { tip } from "../lib/tip";
import type { McpListInfo, McpServerInfo } from "@shared/protocol";
import { app, awayMachine, toast } from "../state/app";
import { machine as windowMachine, os } from "../lib/platform";
import { home } from "../lib/machines";
import { mcpPanel, type McpAction } from "../state/mcp";
import { mcpOpen, setMcpOpen } from "../state/ui";
import { tildify } from "../lib/format";
import { statusLabel } from "../lib/mcp";
import { Dialog } from "./ui/Dialog";
import { Spinner } from "./ui/bits";
import "../styles/mcp.css";

export function McpDialog() {
    const { id, handle, list, error, servers, refresh, chosen, choose, card, busy, run, detailError } = mcpPanel(mcpOpen, () => app.activeId, {
        local: home,
        begin(label) {
            // Reserve the tab while this is still a click. Electron opens no blank window.
            const win = window.open("", "_blank");
            return {
                cancel: () => win?.close(),
                show(url) {
                    if (win && !win.closed) {
                        win.opener = null;
                        win.location.href = url;
                    } else if (!win) window.open(url, "_blank", "noopener");
                    toast(`Sign in to ${label} in your browser.`);
                },
            };
        },
    });
    const close = () => setMcpOpen(undefined);
    createEffect(on(() => app.activeId, (active) => {
        if (mcpOpen() && active !== id()) close();
    }, { defer: true }));
    const loading = (problem: string | undefined) => (
        <Show when={problem} fallback="Loading…">
            <p role="alert">{problem}</p>
            <button class="btn btn-sm" onClick={() => void refresh()}>Try again</button>
        </Show>
    );

    return (
        <Dialog
            open={Boolean(mcpOpen())}
            onClose={close}
            title="MCP servers"
            subtitle={handle()?.view.state.projectName}
            width={600}
            edge
            class="mcp"
            footer={
                <button class="btn" onClick={close}>
                    Close
                </button>
            }
        >
            <Show when={list()} fallback={<div class="blank mcp-empty">{loading(error())}</div>}>
                <Show when={!list()!.trusted}>
                    <div class="mcp-banner">
                        <div class="note">
                            <div class="note-body">
                                This folder isn't trusted, so its <code>.mcp.json</code> servers are off.
                            </div>
                        </div>
                    </div>
                </Show>
                <Show
                    when={servers().length}
                    fallback={
                        <div class="blank mcp-empty">
                            <p class="blank-title">
                                No MCP servers. Add one with <code>cavvy mcp add</code> or in <code>.mcp.json</code>.
                            </p>
                        </div>
                    }
                >
                    <ul class="mcp-list">
                        <For each={servers()}>
                            {(s) => {
                                const open = () => chosen() === s.name;
                                return (
                                    <li class="mcp-item" data-open={open() || undefined}>
                                        <button class="mcp-row" aria-expanded={open()} onClick={() => choose(open() ? undefined : s.name)}>
                                            <ChevronRight size={13} class="chev" data-open={open() || undefined} />
                                            <span class="mcp-name">{s.label}</span>
                                            <span class={`mcp-source ${s.source === "project" ? "mono" : ""}`}>{s.source === "project" ? ".mcp.json" : "settings"}</span>
                                            <span class="grow" />
                                            <StatusChip s={s} />
                                        </button>
                                        <Show when={open()}>
                                            <Show when={card()} fallback={<div class="mcp-detail">{loading(detailError())}</div>}>
                                                {(item) => <Detail s={item().server} list={item().list} choices={item().choices} busy={busy()} run={(action) => void run(action, item().key)} signInLink={item().link} />}
                                            </Show>
                                        </Show>
                                    </li>
                                );
                            }}
                        </For>
                    </ul>
                    <Show when={list()!.omitted}>
                        <div class="mcp-banner mcp-omitted">{list()!.omitted} more servers aren't listed.</div>
                    </Show>
                </Show>
            </Show>
        </Dialog>
    );
}

/** A server's state at its row's end: connecting, connected with what it offers, or a tag for what it needs. */
function StatusChip(p: { s: McpServerInfo }) {
    const st = () => statusLabel(p.s);
    return (
        <Switch fallback={<span class="tag" data-tone={st().tone === "err" ? "red" : st().tone === "warn" ? "amber" : "neutral"}>{st().text}</span>}>
            <Match when={p.s.status === "connecting" || p.s.status === "pending"}>
                <span class="mcp-status">
                    <Spinner size={12} />
                    Connecting…
                </span>
            </Match>
            <Match when={p.s.status === "connected"}>
                <span class="mcp-status">
                    <span class="dot" data-tone="green" />
                    <span class="mcp-status-word">Connected</span>
                    <span class="dim">· {offers(p.s)}</span>
                </span>
            </Match>
        </Switch>
    );
}

interface DetailProps {
    s: McpServerInfo;
    list: McpListInfo;
    busy: boolean;
    choices: ReturnType<typeof mcpChoices>;
    run: (action: McpAction) => void;
    /** The link of a sign-in under way, in case the browser didn't open it. */
    signInLink?: string;
}

function Detail(p: DetailProps) {
    return (
        <div class="mcp-detail">
            <Show when={p.choices.review} fallback={<Info {...p} />}>
                <Show when={p.s.approval?.state === "needs-approval"}>
                    <div class="note" data-tone="amber">
                        <div class="note-body">
                            {p.s.approval?.reason === "changed" ? "What it runs changed since you approved it. " : ""}MCP servers run with your permissions.
                        </div>
                    </div>
                </Show>
                <Show when={p.s.why}>
                    <div class="note" data-tone="amber">
                        <div class="note-body">{p.s.why}</div>
                    </div>
                </Show>
                <Facts s={p.s} />
                <Notes s={p.s} />
                <p class="mcp-meaning">{p.list.meaning}</p>
                <Show when={p.s.disabledInFile}>
                    <p class="mcp-meaning">It's turned off in .mcp.json.</p>
                </Show>
                <Show when={p.list.trusted && !p.list.userTrusted}>
                    <div class="note" data-tone="amber">
                        <div class="note-body">Trust this folder to approve its servers.</div>
                    </div>
                </Show>
                <div class="mcp-actions">
                    <Show when={p.choices.reject}>
                        <button class="btn btn-sm" disabled={p.busy} onClick={() => p.run("reject")}>
                            Reject
                        </button>
                    </Show>
                    <Show
                        when={p.list.userTrusted}
                        fallback={
                            <button class="btn btn-sm" disabled={p.busy || !p.list.trusted} onClick={() => p.run("trust")}>
                                Trust this folder…
                            </button>
                        }
                    >
                        <button class="btn btn-sm btn-primary" disabled={p.busy || !p.choices.approve || !p.list.trusted} onClick={() => p.run("approve")}>
                            Approve and connect
                        </button>
                    </Show>
                </div>
            </Show>
        </div>
    );
}

/** A server that isn't asking: what it runs, why it failed, and what can be done. */
function Info(p: DetailProps) {
    return (
        <>
            <Show when={p.choices.signin}>
                <div class="note" data-tone="amber" role="status">
                    <div class="note-body">
                        This server needs you to sign in.
                        <Show when={p.signInLink}>
                            {" "}Didn't open?{" "}
                            <a href={p.signInLink} target="_blank" rel="noopener noreferrer">
                                Open the sign-in page
                            </a>
                        </Show>
                    </div>
                </div>
            </Show>
            <Show when={p.s.error && !p.choices.signin}>
                <div class="note" data-tone="red">
                    <div class="note-body mono mcp-error">{p.s.error}</div>
                </div>
            </Show>
            <Facts s={p.s} />
            <Show when={p.s.approval?.viaAll}>
                <p class="mcp-meaning">Your settings approve every .mcp.json server, whatever it runs.</p>
            </Show>
            <Show when={p.s.disabledInFile}>
                <p class="mcp-meaning">Turned off in .mcp.json.</p>
            </Show>
            <Notes s={p.s} />
            <div class="mcp-actions">
                <Show when={p.choices.signout}>
                    <button class="btn btn-sm" disabled={p.busy} onClick={() => p.run("signout")}>
                        Sign out
                    </button>
                </Show>
                <Show when={p.choices.revoke}>
                    <button class="btn btn-sm" disabled={p.busy} {...tip("It stops, and asks for approval again")} onClick={() => p.run("revoke")}>
                        Revoke approval
                    </button>
                </Show>
                <Show when={p.choices.reject}>
                    <button class="btn btn-sm" disabled={p.busy} {...tip("It stops, and stays off until you approve it again")} onClick={() => p.run("reject")}>
                        Reject
                    </button>
                </Show>
                <Show when={p.choices.reconnect}>
                    <button class={`btn btn-sm ${p.s.status === "failed" ? "btn-primary" : ""}`} disabled={p.busy} onClick={() => p.run("reconnect")}>
                        Reconnect
                    </button>
                </Show>
                <Show when={p.choices.signin}>
                    <button class="btn btn-sm btn-primary" disabled={p.busy} onClick={() => p.run("signin")}>
                        {p.signInLink ? "Sign in again…" : "Sign in…"}
                    </button>
                </Show>
            </div>
        </>
    );
}

function Fact(p: { label: string; mono?: boolean; class?: string; children: JSX.Element }) {
    return (
        <>
            <dt>{p.label}</dt>
            <dd class={`${p.mono ? "mono" : ""} ${p.class ?? ""}`}>{p.children}</dd>
        </>
    );
}

function Names(p: { names?: string[] }) {
    return (
        <Show when={p.names?.length} fallback={<span class="dim">none</span>}>
            {p.names!.join(", ")} <span class="dim">· values not shown</span>
        </Show>
    );
}

function Facts(p: { s: McpServerInfo }) {
    return (
        <dl class="facts">
            <Show
                when={p.s.transport !== "stdio"}
                fallback={
                    <>
                        <Fact label="Command" mono>{p.s.command}</Fact>
                        <Show when={p.s.args?.length}>
                            {/* Each argument on a line of its own, so its spaces and quotes show. */}
                            <Fact label="Arguments" mono class="facts-lines">
                                <For each={p.s.args}>{(a) => <span class="mcp-arg">{a}</span>}</For>
                            </Fact>
                        </Show>
                        <Fact label="Runs in" mono>{p.s.cwd}</Fact>
                        <Show when={p.s.envNames?.length}>
                            <Fact label="Environment" mono>
                                <Names names={p.s.envNames} />
                            </Fact>
                        </Show>
                    </>
                }
            >
                <Fact label="Address" mono>{p.s.url}</Fact>
                <Show when={p.s.headerNames?.length}>
                    <Fact label="Headers" mono>
                        <Names names={p.s.headerNames} />
                    </Fact>
                </Show>
            </Show>
            <Fact label="Transport">
                {transportName(p.s.transport)} on {awayMachine(app.activeId) ?? windowMachine ?? (os === "macos" ? "This Mac" : "this computer")}
            </Fact>
            <Show when={p.s.status === "connected"}>
                <Fact label="Offers">
                    {offers(p.s, true)}
                </Fact>
            </Show>
            <Fact label="Declared in" mono={Boolean(p.s.declaredIn)}>
                {p.s.declaredIn ? tildify(p.s.declaredIn, app.hello?.homeDir) : "Your settings"}
            </Fact>
        </dl>
    );
}

function Notes(p: { s: McpServerInfo }) {
    return (
        <>
            <Show when={p.s.masked}>
                <p class="mcp-meaning">Values that look like secrets are masked.</p>
            </Show>
            <Show when={p.s.hidden}>
                <div class="note" data-tone="amber">
                    <div class="note-body">It contains invisible or control characters, shown as ⟨U+…⟩.</div>
                </div>
            </Show>
            <For each={p.s.cut}>
                {(c) => (
                    <div class="note" data-tone="amber">
                        <div class="note-body">Cut to fit: {c}.</div>
                    </div>
                )}
            </For>
        </>
    );
}
