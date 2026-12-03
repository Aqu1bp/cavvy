// The GitHub page (docs/pull-requests.md): one project's pull requests and issues, over the session area as
// Settings is. A list on the left, the one picked on the right; in a narrow window the list hides while one is open.
// What stops the whole page (no GitHub CLI, signed out, not a repository on GitHub) is said in its place, with the
// way out of it.

import { createEffect, createSignal, Match, on, onCleanup, onMount, Show, Switch, type JSX } from "solid-js";
import { ChevronDown, CircleDot, Check, GitPullRequest, Plus, RefreshCw, X } from "lucide-solid";
import { Menu } from "../ui/Menu";
import { CopyButton, Spinner } from "../ui/bits";
import { isDesktop, openExternal, os } from "../../lib/platform";
import { numberIn, timeAt } from "../../lib/github-format";
import { withShortcut } from "../../state/keybindings";
import { prefs } from "../../state/prefs";
import { githubPage } from "../../state/ui";
import { demo, enter, gh, leave, loadContext, pickRepo, rateLow, readOnly, repoRef, signIn } from "../../state/github";
import { Refused } from "./bits";
import { Issue } from "./Issue";
import { pageKeys } from "./keys";
import { Lists } from "./Lists";
import { back, close, go, openNumber } from "./nav";
import { NewIssue } from "./NewIssue";
import { PullRequest } from "./PullRequest";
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

/** Open pull request…: `#123` or a link to one in this repository. */
function AskNumber() {
    const [text, setText] = createSignal("");
    const [failure, setFailure] = createSignal<string>();
    const open = () => {
        const n = numberIn(text(), gh.repo ?? "");
        if (n === undefined) return void setFailure(/github\.com/i.test(text()) ? `That isn't in ${gh.repo}.` : "Enter a number or a link.");
        openNumber(n);
    };
    return (
        <div class="blank gh-detail-blank">
            <form class="gh-ask" onSubmit={(e) => (e.preventDefault(), open())}>
                <label class="field">
                    <span class="field-label">Open pull request</span>
                    <input class="input" autofocus value={text()} placeholder="#123 or a link" spellcheck={false} onInput={(e) => (setText(e.currentTarget.value), setFailure(undefined))} />
                </label>
                <button type="submit" class="btn btn-primary" disabled={!text().trim()}>
                    Open
                </button>
            </form>
            <Refused message={failure()} />
        </div>
    );
}

/**
 * `rail`: the rail's own two buttons (show it, new session), for the bar while the rail is hidden. Handed in by the
 * window (App.tsx) rather than imported: a chunk that takes anything from the window's own has the bundler move what
 * they share out of it, into more files loaded at startup.
 */
export function GitHubPage(p: { rail: () => JSX.Element }) {
    const place = () => githubPage()!;
    // The folder the page is on: its repositories are read when it changes, and what's watched let go as it leaves.
    createEffect(on(() => [place().cwd, place().sessionId, place().home, place().repo] as const, ([cwd, sessionId, home, repo]) => enter({ cwd, sessionId, home }, repo)));
    onCleanup(leave);
    const kind = () => place().kind;
    const one = () => place().number !== undefined || Boolean(place().create) || Boolean(place().ask);
    const issuesOff = () => kind() === "issue" && repoRef() !== undefined && !repoRef()!.hasIssues;

    const [repoMenu, setRepoMenu] = createSignal(false);
    let repoBtn: HTMLButtonElement | undefined;

    onMount(() => {
        // Before the window's own keys (App.tsx), which leave Esc and ⌘F under this page to it.
        const onKey = (e: KeyboardEvent) => {
            if (!githubPage() || e.defaultPrevented) return;
            // A dialog, a menu or Settings over the page has the keys.
            if (document.querySelector(".dialog-backdrop, .popover") || document.querySelector(".settings-sheet")) return;
            const typing = (e.target as HTMLElement | null)?.matches?.("input, textarea, select, [contenteditable]");
            const mod = e.metaKey || e.ctrlKey;
            if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
                if (pageKeys.find?.()) (e.preventDefault(), e.stopImmediatePropagation());
                return;
            }
            if (mod || e.altKey) return;
            if (e.key === "Escape") {
                // A field's Esc is its own (it cancels what's being written); from anywhere else: back, then out.
                if (typing) return void (e.target as HTMLElement).blur();
                e.preventDefault();
                back();
                return;
            }
            // The single keys act only while no text field has the focus: typing a comment never triggers them.
            if (typing || e.shiftKey) return;
            const k = e.key.toLowerCase();
            const run = k === "/" ? pageKeys.search : k === "j" ? pageKeys.j : k === "k" ? pageKeys.k : k === "v" ? pageKeys.v : k === "r" ? pageKeys.r : /^[1-4]$/.test(k) && pageKeys.tab ? () => pageKeys.tab!(Number(k)) : undefined;
            if (!run) return;
            // Not a diff's own keys (its rows take C and Enter; J, K and V aren't among them).
            e.preventDefault();
            run();
        };
        window.addEventListener("keydown", onKey, true);
        onCleanup(() => window.removeEventListener("keydown", onKey, true));
    });

    const refresh = () => (gh.block || !gh.ctx ? void loadContext().catch(() => undefined) : pageKeys.r?.());
    const end = (
        <>
            <Show when={gh.ctx && !gh.block}>
                <div class="segmented segmented-sm gh-kinds" role="radiogroup" aria-label="Pull requests or issues">
                    <button class="segmented-item" role="radio" aria-checked={kind() === "pr"} title={withShortcut("Pull requests", "app:pullRequests")} onClick={() => go({ kind: "pr", number: undefined })}>
                        <GitPullRequest size={13} /> Pull requests
                    </button>
                    <button class="segmented-item" role="radio" aria-checked={kind() === "issue"} title={withShortcut("Issues", "app:issues")} onClick={() => go({ kind: "issue", number: undefined })}>
                        <CircleDot size={13} /> Issues
                    </button>
                </div>
                <Show when={repoRef()?.hasIssues && !readOnly()}>
                    <button class="btn btn-sm gh-new-btn" onClick={() => go({ kind: "issue", create: true })}>
                        <Plus size={13} /> New issue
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
        <section class="gh-page" data-one={one() ? "on" : "off"} data-kind={kind()} aria-label="GitHub">
            {/* The title bar every main view has (Header.tsx TitleBar), as tall as the one it covers. */}
            <header class={`main-head header ${isDesktop && os === "macos" ? "traffic" : ""} ${prefs.sidebar ? "" : "rail-off"}`}>
                <div class="bar-rail">
                    <div class="bar-rail-in main-head-lead">{p.rail()}</div>
                </div>
                <nav class="main-title" aria-label="Repository">
                <Show when={gh.ctx} fallback={<h1 class="main-title-btn">GitHub</h1>}>
                    <Show when={gh.ctx!.repos.length > 1} fallback={<h1 class="main-title-btn selectable">{gh.repo}</h1>}>
                        <button ref={repoBtn} class="main-title-btn gh-repo-btn" aria-haspopup="menu" aria-expanded={repoMenu()} title="Choose the repository" onClick={() => setRepoMenu(!repoMenu())}>
                            {gh.repo} <ChevronDown size={13} />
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
                <Show when={gh.ctx} fallback={<div class="blank gh-blocked">{gh.ctxLoading ? <Spinner size={16} class="blank-spinner" /> : <button class="btn btn-sm" onClick={refresh}>Try again</button>}</div>}>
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
                                Couldn't reach GitHub. Showing what was read at {timeAt(gh.offline!)}.{" "}
                                <button class="link-btn" onClick={refresh}>
                                    Try again
                                </button>
                            </p>
                        </Show>
                    </div>
                    <div class="gh-cols">
                        <Show when={!issuesOff()} fallback={<div class="blank selectable gh-blocked"><p class="blank-title">Issues are turned off for this repository.</p></div>}>
                            <Show when={gh.repo} keyed>
                                <Lists kind={kind()} open={place().number} />
                                <div class="gh-detail">
                                    <Switch fallback={<div class="blank gh-detail-blank"><p class="blank-title">{kind() === "pr" ? "Pick a pull request" : "Pick an issue"}</p></div>}>
                                        <Match when={place().ask}>
                                            <AskNumber />
                                        </Match>
                                        <Match when={place().create}>
                                            <NewIssue />
                                        </Match>
                                        <Match when={kind() === "pr" && place().number} keyed>
                                            {(n) => <PullRequest number={n} tab={place().tab ?? "conversation"} />}
                                        </Match>
                                        <Match when={kind() === "issue" && place().number} keyed>
                                            {(n) => <Issue number={n} />}
                                        </Match>
                                    </Switch>
                                </div>
                            </Show>
                        </Show>
                    </div>
                </Show>
            </Show>
        </section>
    );
}
