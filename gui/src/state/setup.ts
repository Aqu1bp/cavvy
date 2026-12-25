// The setup screen's own state (components/Setup.tsx), loaded with it: how each agent CLI stands on this computer
// (asked of the CLI itself), a sign-in Cavvy runs for one, and what the user asked to be turned on.

import { createEffect, createRoot, untrack } from "solid-js";
import { createStore } from "solid-js/store";
import type { AccountInfo, CliSignIn, ProviderInfo, SignInAction } from "@shared/protocol";
import { app, noModel, rpc } from "./app";
import { refreshModels, refreshProviders, refreshSettings } from "./events";
import { toast } from "./toasts";
import { terminalActions } from "./ui";
import { machine } from "../lib/platform";

export interface CliState {
    /** Asked whether it's signed in, with no answer yet. */
    checking?: boolean;
    /** Its starting account, as the CLI last said. */
    account?: AccountInfo;
    /** A sign-in under way: how it stands. */
    signIn?: CliSignIn["view"];
    /** Asked for, with nothing to show yet (the sign-in's first view, the install's start, being turned on). */
    busy?: "signin" | "install" | "connect";
    /** Why what was last asked didn't work, in the CLI's or Cavvy's own words. */
    error?: string;
    /** Whether Continue turns it on, once the user has said; found signed in, it's on until they say otherwise. */
    wanted?: boolean;
}

const [clis, setClis] = createStore<Record<string, CliState>>({});
export { clis };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Changes one CLI's row; a value left undefined is taken off it. */
const patch = (id: string, p: Partial<CliState>) => setClis(id, (s) => ({ ...s, ...p }));

// The server stops a sign-in as its window's connection goes, and can't say so: its tile offers it again.
createRoot(() => createEffect(() => {
    if (app.conn === "open") return;
    untrack(() => {
        for (const [id, s] of Object.entries(clis)) if (s.signIn || s.busy === "signin") patch(id, { signIn: undefined, busy: undefined });
    });
}));

/** How long a sign-in still open in the browser can take once the user has gone on without it. */
const LEFT_MS = 10 * 60_000;
let left: ReturnType<typeof setTimeout> | undefined;

/** The tiles are up. Returns what to do as they go: a sign-in that gave up is let go of, else it's asked about for good. */
export function tilesUp(): () => void {
    clearTimeout(left);
    const letGo = (all: boolean) => {
        for (const [id, s] of Object.entries(clis)) if (s.signIn && (all || s.signIn.ended || s.signIn.expired)) void signInAct(id, { action: "later" });
    };
    return () => {
        letGo(false);
        left = setTimeout(() => letGo(true), LEFT_MS);
    };
}

/** The agent CLIs this computer could use, as Settings lists them. */
export const cliProviders = () => app.providers.filter((p) => p.agentCli && !p.search);

/** The account new sessions start on: the one a tile is about. */
const mainAccount = (id: string) => app.providers.find((p) => p.id === id)?.agentCli?.defaultAccount ?? "default";

/** That account: as the CLI just said, else as the providers have it (another was made the starting one since). */
export const accountOf = (pr: ProviderInfo) => {
    const [main, said] = [mainAccount(pr.id), clis[pr.id]?.account];
    return said?.id === main ? said : pr.agentCli?.accounts?.find((a) => a.id === main);
};

/** Asks an installed CLI whether it's signed in, and as whom. */
export async function checkCli(id: string) {
    if (clis[id]?.checking) return;
    patch(id, { checking: true });
    try {
        const accounts = await rpc.call("accounts.list", { provider: id, refresh: true });
        patch(id, { account: accounts.find((a) => a.id === mainAccount(id)) });
    } catch {
        // Unknown: its row offers the sign-in, which asks again.
        patch(id, { account: undefined });
    } finally {
        patch(id, { checking: undefined });
    }
}

/** A sign-in in the terminal ended: its tile asks how it stands. True when it's signed in, and then it's wanted. */
export function loginEnded(id: string, accountId: string): Promise<boolean> | undefined {
    if (accountId !== mainAccount(id)) return undefined;
    patch(id, { account: undefined, error: undefined, wanted: undefined });
    return Promise.all([checkCli(id), refreshProviders().catch(() => undefined)]).then(() => clis[id]?.account?.signedIn === true && !clis[id]?.account?.free);
}

/** Signed in (or usable without, on its free models) and not turned on yet: Continue can turn it on. */
export const ready = (pr: ProviderInfo) => {
    // Once the CLI has answered: until then its tile says it's checking, with nothing to pick.
    const a = clis[pr.id]?.account && accountOf(pr);
    return Boolean(pr.agentCli?.installed && !pr.configured && a && !a.invalid && (a.signedIn === true || a.free));
};

/** Whether Continue turns `pr` on: as the user set it, else on for one found signed in to a plan (a free one, or one billed to an API key, waits to be asked). */
export const wanted = (pr: ProviderInfo) => ready(pr) && (clis[pr.id]?.wanted ?? !(accountOf(pr)?.free || accountOf(pr)?.apiKey));

export const setWanted = (id: string, on: boolean) => patch(id, { wanted: on });

/** The CLI's own sign-in: run by Cavvy where it can show it here, else in a terminal. */
export async function signIn(pr: ProviderInfo) {
    patch(pr.id, { error: undefined });
    // Cavvy's own is the Default account's.
    const main = mainAccount(pr.id);
    if (main !== "default") return void terminalActions.loginAccount?.(pr.id, main, [pr.name, pr.agentCli?.accounts?.find((a) => a.id === main)?.name].filter(Boolean).join(" · "));
    if (!pr.agentCli?.signInHere) return void terminalActions.loginAccount?.(pr.id, main, pr.name);
    patch(pr.id, { busy: "signin" });
    try {
        await rpc.call("providers.signIn", { provider: pr.id });
    } catch (e) {
        patch(pr.id, { busy: undefined, error: message(e) });
    }
}

export async function signInAct(id: string, action: SignInAction) {
    try {
        await rpc.call("providers.signInAct", { provider: id, action });
    } catch (e) {
        patch(id, { error: message(e) });
    }
}

/** What the server says of a sign-in started here (the `providers.signIn` event). */
export function onCliSignIn(ev: CliSignIn) {
    if (ev.view) {
        // A step Cavvy can't show in a row (a command to run by hand): the CLI's own sign-in, in a terminal.
        if (ev.view.step === "command" || ev.view.step === "typed" || ev.view.step === "token" || ev.view.step === "list") {
            void signInAct(ev.provider, { action: "later" });
            const pr = app.providers.find((p) => p.id === ev.provider);
            if (pr) terminalActions.loginAccount?.(pr.id, "default", pr.name);
            return;
        }
        patch(ev.provider, { busy: undefined, signIn: ev.view });
        return;
    }
    patch(ev.provider, { busy: undefined, signIn: undefined, error: ev.error });
    // Signed in and on: its row says so from the providers; signed in but not on, it's ready to be.
    if (ev.end === "in") void Promise.all([checkCli(ev.provider), refreshProviders(), refreshModels(), refreshSettings()]).catch(() => undefined);
}

/** Installs a CLI with its own installer, here in the background: the providers say while it runs and how it ended. */
export async function install(pr: ProviderInfo) {
    patch(pr.id, { error: undefined, busy: "install" });
    try {
        await rpc.call("providers.install", { provider: pr.id });
        await refreshProviders();
    } catch (e) {
        patch(pr.id, { error: message(e) });
    } finally {
        patch(pr.id, { busy: undefined });
    }
}

/**
 * Turns on each CLI the user wants, in the order listed (the first becomes the model new sessions start on). Returns
 * once there's a model: each takes seconds to list its own, so the others follow while the user goes on. All are asked
 * for at once, and the server takes them in turn: they're turned on even if this window goes elsewhere meanwhile. One
 * that can't be says why on its tile and is no longer wanted. True when none had failed by then.
 */
export async function connectWanted(): Promise<boolean> {
    const next = cliProviders().filter((pr) => wanted(pr) && clis[pr.id]?.busy !== "connect").map((pr) => ({ pr, done: connect(pr) }));
    let ok = true;
    while (next.length && (!app.modelsLoaded || noModel())) ok = (await next.shift()!.done) && ok;
    for (const { pr, done } of next) void done.then((on) => on || toast(`Couldn't connect ${pr.name}`, "warn"));
    return ok;
}

async function connect(pr: ProviderInfo): Promise<boolean> {
    patch(pr.id, { busy: "connect", error: undefined });
    let ok = true;
    try {
        const r = await rpc.call("providers.connectCli", { provider: pr.id });
        // Billed to a key, not a plan: also said here, for one that has changed since it was asked.
        if (r.warning) toast(r.warning, "warn");
    } catch (e) {
        ok = false;
        patch(pr.id, { wanted: false, error: message(e) });
        void checkCli(pr.id);
    }
    await Promise.all([refreshProviders(), refreshModels(), refreshSettings()]).catch(() => undefined);
    patch(pr.id, { busy: undefined });
    return ok;
}

/** Saves a pasted API key; the provider is told from the key. Returns its provider's name, or throws why not. */
export async function addKey(key: string): Promise<string> {
    const r = await rpc.call("providers.setKey", { key });
    // Not checked, or not the one that will be used.
    if (r.warning) toast(r.warning, "warn");
    await Promise.all([refreshProviders(), refreshModels(), refreshSettings()]).catch(() => undefined);
    return app.providers.find((p) => p.id === r.provider)?.name ?? r.provider;
}

const FIRST_FOLDER_KEY = "cavvy.firstFolder";

/** Setting up opened this folder. The recent ones are those with sessions, so until it has one it's kept here. */
export function keepFirstFolder() {
    try {
        if (app.homeCwd) localStorage.setItem(FIRST_FOLDER_KEY, app.homeCwd);
    } catch {}
}

/** The folder kept, if it's still there: what Home starts in while there are no recent ones. This computer's only. */
export async function firstFolder(): Promise<string | undefined> {
    const path = machine ? undefined : localStorage.getItem(FIRST_FOLDER_KEY);
    return path && (await rpc.call("projects.inspect", { path })).exists ? path : undefined;
}
