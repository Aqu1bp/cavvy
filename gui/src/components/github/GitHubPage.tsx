// The GitHub page (docs/pull-requests.md): one project's pull requests and issues, over the session area as
// Settings is. A list on the left, the one picked on the right; in a narrow window the list hides while one is open.
// What stops the whole page (no GitHub CLI, signed out, not a repository on GitHub) is said in its place, with the
// way out of it.

import { createEffect, createSignal, Match, on, onCleanup, onMount, Show, Switch, untrack, type JSX } from "solid-js";
import type { GhPrSummary } from "@shared/protocol";
import { ChevronDown, CircleDot, Check, GitPullRequest, Plus, RefreshCw, X } from "lucide-solid";
import { Menu } from "../ui/Menu";
import { CopyButton, Spinner } from "../ui/bits";
import { isDesktop, openExternal, os } from "../../lib/platform";
import { failureLine, offlineLine, timeAt } from "../../lib/github-format";
import { actionOf, withShortcut } from "../../state/keybindings";
import { prefs } from "../../state/prefs";
import { app } from "../../state/app";
import { githubPage, setRailOpen, setSettingsTab, settingsTab } from "../../state/ui";
import { demo, enter, gh, leave, loadContext, pickRepo, rateLow, readOnly, repoRef, resolveNumber, signIn } from "../../state/github";
import { Refused } from "./bits";
import { Issue } from "./Issue";
import { pageKeys } from "./keys";
import { Lists } from "./Lists";
import { arrive, back, beneath, close, go, left, place } from "./nav";
import { NewIssue } from "./NewIssue";
import { PickNumber, type PickItem } from "./PickNumber";
import { PullRequest, StateIcon } from "./PullRequest";
import "../../styles/github.css";

/** What stops the page, in its place: the reason, and what to do about it. */
function Blocked() {
    const block = () => gh.block!;
    const s = () => gh.signIn;
    return (
        <div class="blank selectable gh-blocked" role="alert">
            <Switch fallback={<p class="blank-title">{block().message}</p>}>
                <Match when={block().code === "gh_missing"}>
                    <p class="blank-title">GitHub needs the GitHub CLI.</p>
                    <button class="btn btn-sm" onClick={() => void openExternal("https://cli.github.com")}>
                        How to install
                    </button>
                </Match>
                <Match when={block().code === "sign_in"}>
                    <p class="blank-title">Sign in to GitHub</p>
                    <Show
                        when={s()?.code}
                        fallback={
                            <button class="btn btn-primary" disabled={s()?.pending} aria-busy={s()?.pending} onClick={() => void signIn()}>
                                <Show when={s()?.pending}>
                                    <Spinner size={12} />
                                </Show>
                                Sign in
                            </button>
                        }
                    >
                        {/* The code to enter on GitHub's page, as a session's sign-in card shows it. */}
                        <div class="gh-signin">
                            <code class="gh-signin-code">{s()!.code}</code>
                            <CopyButton text={() => s()!.code!} label="Copy the code" words="Copy" />
                            <Show when={s()!.url}>
                                <button class="btn btn-sm btn-primary" onClick={() => void openExternal(s()!.url!)}>
                                    Open
                                </button>
                            </Show>
                        </div>
                        <p class="gh-signin-wait" role="status">
                            <Spinner size={12} /> Waiting for GitHub…
                        </p>
                    </Show>
                    <Refused message={s()?.error} />
                </Match>
                <Match when={block().code === "sso"}>
                    <p class="blank-title">{block().message}</p>
                    <Show when={block().url}>
                        <button class="btn btn-sm btn-primary" onClick={() => void openExternal(block().url!)}>
                            Authorize
                        </button>
                    </Show>
                    <button class="btn btn-sm" onClick={() => void loadContext().catch(() => undefined)}>
                        Try again
                    </button>
                </Match>
                <Match when={block().code === "not_git"}>
                    <p class="blank-title">This folder isn't a Git repository.</p>
                </Match>
                <Match when={block().code === "not_github"}>
                    <p class="blank-title">This project isn't on GitHub.</p>
                </Match>
            </Switch>
        </div>
    );
}

/**
 * What's typed in Open pull request…, kept outside its box: the box is there from the page's first frame, before the
 * folder's repository is read (the better part of a second on a fresh window), and drawn again beside the lists
 * once it is, with what was typed meanwhile.
 */
const [text, setText] = createSignal("");
/** Enter came before there was anything to pick: the first is opened once there is (by the box as drawn then). */
const [waiting, setWaiting] = createSignal(false);
/** A number typed is being looked up: a pull request or an issue. */
const [opening, setOpening] = createSignal(false);
/** Which lookup is the one waited on: one left behind opens nothing. */
let lookups = 0;
const forget = () => (lookups++, setText(""), setWaiting(false), setOpening(false));

/** Open pull request…: the open ones to pick from; `#123` or a link opens any other, and an issue too. */
function OpenPicker() {
    const open = async (n: number, item?: PickItem) => {
        if (item) return void (forget(), go({ kind: "pr", number: n }));
        // Typed, not picked from the list: GitHub says which it is.
        const repo = gh.repo;
        const mine = ++lookups;
        setOpening(true);
        const kind = await resolveNumber(n).catch(() => undefined);
        // Left meanwhile (Esc, another page): it isn't opened after all.
        if (mine !== lookups) return;
        setOpening(false);
        if (kind && gh.repo === repo && place()?.ask) (forget(), go({ kind, number: n }));
    };
    // Left without opening one: the next time starts empty. (Drawn again as the repository's lists come in, it doesn't.)
    onCleanup(() => place()?.ask || forget());
    return (
        <div class="gh-pick-pane">
            <h2 class="gh-pick-title">Open pull request</h2>
            <PickNumber
                kind="pr"
                label="Open pull request"
                text={text}
                setText={(t) => (setWaiting(false), setText(t))}
                waiting={waiting}
                setWaiting={setWaiting}
                byNumber={(n) => `Open #${n}`}
                icon={(pr) => <StateIcon state={(pr as GhPrSummary).state} size={14} />}
                onPick={(n, item) => void open(n, item)}
                busy={opening()}
                onEscape={back}
                onPage
            />
        </div>
    );
}

/**
 * `rail`: the rail's own two buttons (show it, new session), for the bar while the rail is hidden. Handed in by the
 * window (App.tsx) rather than imported: a chunk that takes anything from the window's own has the bundler move what
 * they share out of it, into more files loaded at startup.
 */
export function GitHubPage(p: { rail: () => JSX.Element }) {
    // What was asked for (state/ui.ts githubPage) becomes where the page is (nav.ts): now, and for each request after.
    arrive(untrack(githubPage));
    createEffect(on(githubPage, arrive, { defer: true }));
    onCleanup(() => {
        leave();
        left();
        // (What was being typed in Open pull request…, and an Enter still waiting, go with the page.)
        forget();
    });
    return (
        <Show when={place()}>
            <Page rail={p.rail} />
        </Show>
    );
}

/** The window's keys that still act with the page up: the rest would act on the session it covers. */
const PASSES = new Set(["app:commandPalette", "app:settings", "app:newSession", "app:toggleSidebar", "app:previousSession", "app:nextSession", "app:pullRequests", "app:issues"]);

function Page(p: { rail: () => JSX.Element }) {
    const at = () => place()!;
    // The folder the page is on: its repositories are read when it changes.
    createEffect(on(() => [at().cwd, at().sessionId, at().home, at().repo] as const, ([cwd, sessionId, home, repo]) => enter({ cwd, sessionId, home }, repo)));
    // One asked for by a link to a repository that isn't among the folder's (a tool card's, of something the agent
    // read elsewhere): it's GitHub's own page that shows it, and the session stays in front.
    createEffect(() => {
        const a = at();
        const w = gh.where;
        if (!a.repo || a.number === undefined || gh.ctxLoading || w?.cwd !== a.cwd || w.sessionId !== a.sessionId) return;
        // Known not to be the folder's: its repositories are read and it isn't one, or the folder has none on GitHub.
        const none = gh.block?.code === "not_git" || gh.block?.code === "not_github";
        if (!none && (!gh.ctx || gh.ctx.repos.some((r) => r.repo.toLowerCase() === a.repo!.toLowerCase()))) return;
        void openExternal(`https://github.com/${a.repo}/${a.kind === "pr" ? "pull" : "issues"}/${a.number}`);
        close();
    });
    const kind = () => at().kind;
    /** The one drawn: under Open pull request…, the one it was asked for over. */
    const shown = () => beneath() ?? at();
    /** What had the focus in it last: it has it again when the box over it closes. */
    let focused: HTMLElement | undefined;
    createEffect(on(() => Boolean(at().ask), (asking, was) => void (was && !asking && focused?.isConnected && focused.focus({ preventScroll: true })), { defer: true }));
    const one = () => at().number !== undefined || Boolean(at().create) || Boolean(at().ask);
    const issuesOff = () => kind() === "issue" && repoRef() !== undefined && !repoRef()!.hasIssues;

    const [repoMenu, setRepoMenu] = createSignal(false);
    let repoBtn: HTMLButtonElement | undefined;

    // The page covers the session, which stays mounted under it (App.tsx, lib/cover.ts): what was open or focused
    // there lets go, as it does under Settings. A request made from Settings closes Settings.
    createEffect(on(githubPage, () => setSettingsTab(undefined)));
    onMount(() => {
        setRailOpen(false);
        const focused = document.activeElement as HTMLElement | null;
        if (focused?.closest?.(".main > .keep, .insp")) focused.blur();
        for (const menu of document.querySelectorAll(".popover")) menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    // Another session picked (the sidebar, a notification), or Home: the page leaves, to show it.
    createEffect(on(() => app.activeId, close, { defer: true }));

    onMount(() => {
        /** A dialog or Settings over the page has the keys. */
        const under = () => Boolean(settingsTab() || document.querySelector(".dialog-backdrop"));
        // The page's own keys, before the window's (App.tsx).
        const onKey = (e: KeyboardEvent) => {
            if (e.defaultPrevented || under() || document.querySelector(".popover")) return;
            const typing = (e.target as HTMLElement | null)?.matches?.("input, textarea, select, [contenteditable]");
            const mod = e.metaKey || e.ctrlKey;
            // (Under Open pull request…, what's kept there isn't on screen: its keys aren't the page's until it's back.)
            const asking = Boolean(at().ask);
            if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
                if (!asking && pageKeys.find?.()) (e.preventDefault(), e.stopImmediatePropagation());
                return;
            }
            if (mod || e.altKey) return;
            if (e.key === "Escape") {
                // A field's Esc is its own (it cancels what's being written, below); from anywhere else: back, then out.
                if (typing) return;
                e.preventDefault();
                back();
                return;
            }
            // The single keys act only while no text field has the focus: typing a comment never triggers them.
            if (typing || e.shiftKey || asking) return;
            // ↓ with nothing in focus goes into the list.
            if (e.key === "ArrowDown" && !mod && !e.altKey && (document.activeElement === document.body || !document.activeElement)) {
                const row = document.querySelector<HTMLElement>(".gh-page[data-one=\"off\"] .gh-rows .gh-row") ?? document.querySelector<HTMLElement>(".gh-list:not([hidden]) .gh-rows .gh-row");
                if (row?.offsetParent) (e.preventDefault(), row.focus());
                return;
            }
            const k = e.key.toLowerCase();
            const run = k === "/" ? pageKeys.search : k === "j" ? pageKeys.j : k === "k" ? pageKeys.k : k === "v" ? pageKeys.v : k === "r" ? pageKeys.r : /^[1-4]$/.test(k) && pageKeys.tab ? () => pageKeys.tab!(Number(k)) : undefined;
            if (!run) return;
            e.preventDefault();
            run();
        };
        // And after them: Esc, and the window's keys that act on a session (find, the model picker, the diff reader,
        // interrupting a turn), stop here. The window listens on itself, after the document.
        const hold = (e: KeyboardEvent) => {
            if (under()) return;
            // Esc in a field that didn't take it for itself (one that cancels stops it before here) leaves the field:
            // after its own handlers, so a rename's Esc cancels before the blur would save it.
            if (e.key === "Escape" && !e.defaultPrevented && (e.target as HTMLElement | null)?.matches?.("input, textarea, select, [contenteditable]")) (e.target as HTMLElement).blur();
            const action = actionOf(e, ["Global"]);
            if (e.key === "Escape" || (action && !PASSES.has(action))) e.stopPropagation();
        };
        window.addEventListener("keydown", onKey, true);
        document.addEventListener("keydown", hold);
        onCleanup(() => {
            window.removeEventListener("keydown", onKey, true);
            document.removeEventListener("keydown", hold);
        });
    });

    const refresh = () => (gh.block || !gh.ctx ? void loadContext().catch(() => undefined) : (pageKeys.r?.(), pageKeys.pick?.()));
    /** The offline banner's Try again: everything on screen, the list beside an open one too. */
    const again = () => {
        refresh();
        if (gh.ctx && !gh.block && pageKeys.list !== pageKeys.r) pageKeys.list?.();
    };
    const end = (
        <>
            <Show when={gh.ctx && !gh.block}>
                <div class="segmented segmented-sm gh-kinds" role="radiogroup" aria-label="Pull requests or issues">
                    <button class="segmented-item" role="radio" aria-label="Pull requests" aria-checked={kind() === "pr"} title={withShortcut("Pull requests", "app:pullRequests")} onClick={() => go({ kind: "pr", number: undefined })}>
                        <GitPullRequest size={13} /> <span class="gh-word">Pull requests</span>
                    </button>
                    <button class="segmented-item" role="radio" aria-label="Issues" aria-checked={kind() === "issue"} title={withShortcut("Issues", "app:issues")} onClick={() => go({ kind: "issue", number: undefined })}>
                        <CircleDot size={13} /> <span class="gh-word">Issues</span>
                    </button>
                </div>
                <Show when={repoRef()?.hasIssues && !readOnly()}>
                    <button class="btn btn-sm gh-new-btn" title="New issue" aria-label="New issue" onClick={() => go({ kind: "issue", create: true })}>
                        <Plus size={13} /> <span class="gh-word">New issue</span>
                    </button>
                </Show>
                <button class="icon-btn" title="Read again from GitHub (R)" aria-label="Read again from GitHub" onClick={refresh}>
                    <RefreshCw size={14} />
                </button>
            </Show>
            <button class="icon-btn" title="Close (Esc)" aria-label="Close" onClick={close}>
                <X size={16} />
            </button>
        </>
    );

    return (
        // Settings, opened over the page, covers it as it covers the session.
        <section class="gh-page" data-one={one() ? "on" : "off"} data-kind={kind()} aria-label="GitHub" style={{ display: settingsTab() ? "none" : undefined }}>
            {/* The title bar every main view has (Header.tsx TitleBar), as tall as the one it covers. */}
            <header class={`main-head header ${isDesktop && os === "macos" ? "traffic" : ""} ${prefs.sidebar ? "" : "rail-off"}`}>
                <div class="bar-rail">
                    <div class="bar-rail-in main-head-lead">{p.rail()}</div>
                </div>
                <nav class="main-title" aria-label="Repository">
                <Show when={gh.ctx} fallback={<h1 class="main-title-btn">GitHub</h1>}>
                    <Show when={gh.ctx!.repos.length > 1} fallback={<h1 class="main-title-btn selectable" title={gh.repo}>{gh.repo}</h1>}>
                        <button ref={repoBtn} class="main-title-btn gh-repo-btn" aria-haspopup="menu" aria-expanded={repoMenu()} title="Choose the repository" onClick={() => setRepoMenu(!repoMenu())}>
                            <span class="truncate">{gh.repo}</span> <ChevronDown size={13} />
                        </button>
                        <Menu label="Repository" class="menu" open={repoMenu()} anchor={() => repoBtn} onClose={() => setRepoMenu(false)} align="start" offset={4} width={300}>
                            {gh.ctx!.repos.map((r) => (
                                <button class="menu-item menu-item-two" role="menuitemradio" aria-checked={r.repo === gh.repo} onClick={() => (setRepoMenu(false), pickRepo(r.repo), go({ repo: r.repo, number: undefined }))}>
                                    <span class="menu-check">
                                        <Show when={r.repo === gh.repo}>
                                            <Check size={14} />
                                        </Show>
                                    </span>
                                    <span class="menu-item-text">
                                        <span class="menu-item-name">{r.repo}</span>
                                        <span class="menu-item-sub">
                                            {r.remote}
                                            {r.fork && r.parent ? ` · fork of ${r.parent}` : ""}
                                        </span>
                                    </span>
                                </button>
                            ))}
                        </Menu>
                    </Show>
                    <Show when={demo}>
                        <span class="tag" title="Sample data, made in this window">Demo</span>
                    </Show>
                </Show>
                </nav>
                <span class="grow" />
                {end}
            </header>
            <Show when={!gh.block} fallback={<Blocked />}>
                <Show
                    when={gh.ctx}
                    fallback={
                        // Open pull request…: the box is there at once, to type in while the repository is read.
                        <Show when={!(gh.ctxLoading && at().ask)} fallback={<OpenPicker />}>
                        <div class="blank selectable gh-blocked" role={gh.ctxLoading ? undefined : "alert"}>
                            <Show when={!gh.ctxLoading} fallback={<Spinner size={16} class="blank-spinner" />}>
                                {/* Nothing was read: why, in the lists' place. */}
                                <Show when={gh.ctxError}>{(f) => <p class="blank-title">{failureLine(f())}</p>}</Show>
                                <button class="btn btn-sm" onClick={refresh}>
                                    Try again
                                </button>
                            </Show>
                        </div>
                        </Show>
                    }
                >
                    <div class="gh-banners">
                        <Show when={readOnly()}>
                            <p class="gh-banner" role="status">This repository is archived.</p>
                        </Show>
                        <Show when={rateLow()}>
                            <p class="gh-banner" data-tone="amber" role="status">
                                GitHub's limit is nearly used.{gh.rate?.resetAt ? ` Updates resume at ${timeAt(gh.rate.resetAt)}.` : ""}
                            </p>
                        </Show>
                        <Show when={gh.offline !== undefined}>
                            <p class="gh-banner" data-tone="amber" role="status">
                                {offlineLine(gh.offline!)}{" "}
                                <button class="link-btn" onClick={again}>
                                    Try again
                                </button>
                            </p>
                        </Show>
                    </div>
                    <div class="gh-cols">
                        <Show when={!issuesOff()} fallback={<div class="blank selectable gh-blocked"><p class="blank-title">Issues are turned off for this repository.</p></div>}>
                            <Show when={gh.repo} keyed>
                                <Lists kind={kind()} open={at().number} />
                                <div class="gh-detail">
                                    <Show when={at().ask}>
                                        <OpenPicker />
                                    </Show>
                                    {/* What Open pull request… was asked for over stays under it, as it is: Esc comes back to it. */}
                                    <div class="gh-under" inert={at().ask || undefined} aria-hidden={at().ask ? "true" : undefined} onFocusIn={(e) => (focused = e.target as HTMLElement)}>
                                        <Switch fallback={<Show when={!at().ask}><div class="blank gh-detail-blank"><p class="blank-title">{kind() === "pr" ? "Pick a pull request" : "Pick an issue"}</p></div></Show>}>
                                            <Match when={shown().create && !readOnly()}>
                                                <NewIssue />
                                            </Match>
                                            <Match when={shown().kind === "pr" && shown().number} keyed>
                                                {(n) => <PullRequest number={n} tab={shown().tab ?? "conversation"} />}
                                            </Match>
                                            <Match when={shown().kind === "issue" && shown().number} keyed>
                                                {(n) => <Issue number={n} />}
                                            </Match>
                                        </Switch>
                                    </div>
                                </div>
                            </Show>
                        </Show>
                    </div>
                </Show>
            </Show>
        </section>
    );
}
