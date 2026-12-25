// The app itself: settings, keys, themes, plugins, updates, and saying hello.
import type { PluginListing, PluginScope } from "../../plugins/info";
import type { Scheme as ThemeScheme, ThemeEntry } from "../../themes/format";
import type { EffortLevel, PermissionModeId } from "./common";
import type { FollowUpMode } from "./session";

/** A commit on main the installed desktop app doesn't have yet. */
export interface AppUpdateChange {
    hash: string;
    subject: string;
}

/** Whether the desktop app is behind: a checkout's build behind origin/main, or a downloaded one behind the latest release; and its update if one is running. */
export interface AppUpdateInfo {
    /** Why this copy can't update itself (not the installed desktop app, no record of the checkout it came from); nothing else is set. */
    unavailable?: string;
    /** The installed build's commit, short. */
    installed?: string;
    /** main's latest commit when last checked, short. */
    latest?: string;
    /** main has something the installed build doesn't. */
    available: boolean;
    /** Changes on main since the installed build, newest first: the first 20 of `behind`. */
    changes: AppUpdateChange[];
    behind: number;
    /** What's odd about the installed build, when there's no plain list: built with uncommitted changes, or from a branch. */
    note?: string;
    checkedAt?: number;
    checking: boolean;
    /**
     * An update running: since when, and the last line it printed. `restarting`: built and installed, Cavvy restarts
     * next. `progress`: a downloaded app's download, 0–1, while it comes.
     */
    updating?: { startedAt: number; line: string; restarting: boolean; progress?: number };
    /**
     * A downloaded Cavvy (a release build): it updates to Cavvy's latest release, not from main. `installed` and
     * `latest` are then versions, and `changes` is empty.
     */
    release?: boolean;
    /** The latest release's notes, when it's newer. */
    notes?: string;
    /** The latest release needs a newer macOS than this Mac's: the version it needs. */
    needsSystem?: string;
    /** The latest release is downloaded and checked: restarting Cavvy puts it in place. */
    ready?: boolean;
    /** The last check failed (couldn't fetch main, say): the rest is as of the fetch before. */
    error?: string;
    /** The last update failed, or installed without the app restarting: what happened. Cleared when one starts. */
    failed?: string;
    /** The last update's output. */
    log?: string;
}

/** The settings that hold a model: reset to unset when what they name is removed. */
export type ModelSettingName = "model" | "smallModel" | "reviewModel";

export interface GuiSettings {
    model?: string;
    /** What a new session starts on when `model` is unset, or names something that can't run now (read-only). */
    autoModel?: string;
    smallModel?: string;
    /** The auto-mode reviewer. Unset: Claude Sonnet 5.5 with an Anthropic key, else the session's model. */
    reviewModel?: string;
    effort?: EffortLevel;
    fastMode?: boolean;
    defaultMode?: PermissionModeId;
    showThinking?: boolean;
    /** Agents suggest tasks as cards (false turns it off; true, the default, is stored as unset). */
    suggestTasks?: boolean;
    autoCompact?: boolean;
    /** Compact long conversations left idle (true, the default: one-hour caches; "always": five-minute ones too). */
    idleCompaction?: boolean | "always";
    webSearch?: string;
    /** The Browser tools and pane (false turns them off; true, the default, is stored as unset). */
    browser?: boolean;
    /** The Simulator tools and pane (false turns them off; true, the default, is stored as unset). */
    simulator?: boolean;
    /** Agents may use this Mac's apps (off, the default, is stored as unset). */
    computerUse?: boolean;
    allowBypass?: boolean;
    /** Bypass can always be chosen here (one of the user's servers): the switch that allows it has nothing to do. */
    bypassAlways?: boolean;
    /** A message sent while a turn runs: steer it (default) or wait for it to end. */
    followUpBehavior?: FollowUpMode;
    /** "Open files with": an id from the server's editor list (src/server/editors.ts). */
    editor?: string;
    /** Sessions idle this many days are settled by themselves: 0 (off), 1, 3, 7 (the default) or 14. */
    autoSettleDays?: number;
    /** Keep the computer from idling to sleep while sessions work (default true). */
    keepAwake?: boolean;
    /** Set when keeping it awake can't work on this computer (nothing to run, not installed, or refused). */
    keepAwakeUnavailable?: boolean;
}

/**
 * The keybindings file as it is on disk (`text` undefined: there's none).
 * Each window builds its own keymap from it: what `mod` means depends on the
 * computer the window runs on.
 */
export interface KeybindingsFile {
    path: string;
    text?: string;
    /** It exists but couldn't be read. */
    error?: string;
}

export type { ThemeEntry };

/** A theme of the user's an agent's theme was saved over (theme.apply): its name, and its file's text for Undo. */
export interface ThemeReplaced {
    name: string;
    text: string;
}

/** How a theme came out in a window, for the agent that asked for it (theme.apply). */
export interface ThemeReport {
    request: string;
    /** It's showing (false: the window couldn't find or load it). */
    shown: boolean;
    scheme?: ThemeScheme;
    /** How much of the theme's background lies over its scene so text reads, 0–1: on average, and where it's most. */
    veil?: number;
    veilMost?: number;
    /** Layers (by index in the look shown) that couldn't be drawn. */
    failed?: number[];
    /** The window rests the scene (reduced motion, or the theme's Animate is off). */
    still?: boolean;
    /** The window with the theme on, the app sketched over it with made-up text: a JPEG, in base64. */
    picture?: string;
}

export interface HelloResult {
    version: string;
    protocol: number;
    home: string;
    platform: string;
    homeDir: string;
    /** Who's signed in to this machine, and its name (the sidebar's profile). */
    user: string;
    host: string;
    /** The folder the server was started in, when it's a project. */
    startCwd?: string;
    /** How many servers this Cavvy knows (src/servers), when it has any: a window then shows them beside its own sessions. */
    servers?: number;
    /** The window asking is on another machine, across a network (`cavvy gui --server`): it asks for less at a time. */
    far?: boolean;
}

/** How late the server ran what was due, in ms, since `since` (ms since the epoch): over that many ticks, and the worst. */
export interface LoopLag {
    since: number;
    samples: number;
    p50: number;
    p95: number;
    p99: number;
    max: number;
    /** `cpuMs`: the CPU the server's thread used over that tick; `waits`, `preempted`: the process's switches (src/server/loop-lag.ts). */
    worst: { at: number; ms: number; cpuMs?: number; waits?: number; preempted?: number }[];
}

export interface ServerMemory {
    rssMB: number;
    /** The JS heap as its last collection left it (0 before the first). */
    heapMB: number;
    /** What the allocator holds now and at most so far (the heap's own, buffers, strings' storage, the runtime's). */
    mallocMB: number;
    mallocPeakMB: number;
    arrayBuffersMB: number;
    /** With `types`: a walk of the heap. */
    objects?: number;
    extraMB?: number;
    types?: [string, number][];
}

export type { PluginInfo, PluginListing, PluginScope, MarketplaceInfo as PluginMarketplaceInfo } from "../../plugins/info";

export interface PluginsInfo extends PluginListing {
    /** The folder the states are for, and whether its project settings count. */
    cwd?: string;
    trusted: boolean;
}

export type PluginActionParams =
    | { action: "install"; id: string; scope: PluginScope; cwd?: string }
    | { action: "uninstall" | "enable" | "disable"; id: string; scope?: PluginScope; cwd?: string }
    | { action: "update"; id?: string; cwd?: string }
    | { action: "marketplaceAdd"; source: string; cwd?: string }
    | { action: "marketplaceRemove" | "marketplaceUpdate"; name: string; cwd?: string };

export interface AppMethods {
    /** How late the server's thread runs what's due (src/server/loop-lag.ts): measuring starts with the first call. */
    "server.lag": { params: { reset?: boolean }; result: LoopLag };
    /** What the server's memory is made of (src/server/memory-probe.ts); `types`: the most common kinds of object too. */
    "server.memory": { params: { types?: boolean }; result: ServerMemory };
    /** Sessions whose latest work couldn't be saved (a full disk) and would be lost if Cavvy quit now: the desktop app asks before quitting. */
    /** `working`: this computer's sessions quitting would stop (0 while an update restarts the app). */
    "server.unsaved": { params: Record<string, never>; result: { sessions: { id: string; title: string }[]; working: number } };
    hello: { params: { client?: string }; result: HelloResult };
    "keybindings.get": { params: Record<string, never>; result: KeybindingsFile };
    /** The user's themes in ~/.cavvy/themes, each checked. */
    "themes.list": { params: Record<string, never>; result: ThemeEntry[] };
    /** Deletes one; answers what its file held, for Undo. */
    "themes.remove": { params: { id: string }; result: { text?: string } };
    /** Puts back a deleted one (Undo). */
    "themes.restore": { params: { id: string; text: string; replace?: boolean }; result: null };
    /** A window's answer to theme.apply. */
    "themes.report": { params: ThemeReport; result: null };
    /** The theme a window shows now (null: none) and in which scheme: sent as it changes, for ThemeList. */
    "themes.showing": { params: { id: string | null; scheme: ThemeScheme }; result: null };
    /** Creates the keybindings file from the template when there's none; true when it did. */
    "keybindings.create": { params: Record<string, never>; result: { created: boolean; path: string } };
    /** Plugins and marketplaces, with each plugin's state for `cwd`'s folder (without one: the user's own settings only). */
    "plugins.list": { params: { cwd?: string }; result: PluginsInfo };
    /** Change plugins or marketplaces. Fetching (git, npm) happens before it answers; every open folder reloads after. */
    "plugins.action": { params: PluginActionParams; result: PluginsInfo & { message: string } };
    /** A plugin maker's logo: their GitHub account's avatar (fetched by the server, as the GUI loads no outside images), or null. */
    "plugins.logo": { params: { owner: string }; result: { mediaType: string; data: string } | null };
    "settings.get": { params: { cwd?: string }; result: GuiSettings };
    "settings.update": { params: { patch: GuiSettings }; result: GuiSettings };
    /** Whether the desktop app is behind origin/main, as of the last check. */
    "app.update.get": { params: Record<string, never>; result: AppUpdateInfo };
    /** Fetch origin/main now and compare it with the installed build. `maxAgeMs`: unless the last check is newer than that. */
    "app.update.check": { params: { maxAgeMs?: number }; result: AppUpdateInfo };
    /** Build and install main (scripts/update-desktop.ts), then restart the app. It runs on its own: progress comes as app.update events. */
    "app.update.start": { params: Record<string, never>; result: AppUpdateInfo };
    /**
     * Something went wrong in the window's own code, in a browser: kept in this server's problems log
     * (src/util/problems.ts). The desktop app's window tells the app instead, which keeps it without a server.
     * `message`: what, and on the lines after it where it was thrown, when `stack` doesn't say.
     */
    "problem.report": { params: { message: string; stack?: string; session?: string }; result: null };
}
