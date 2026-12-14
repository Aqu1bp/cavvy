// The setup screen's own state (components/Setup.tsx), loaded with it: how each agent CLI stands on this computer
// (asked of the CLI itself), a sign-in Cavvy runs for one, and what the user asked to be turned on.

import { createStore } from "solid-js/store";
import type { AccountInfo, CliSignIn, ProviderInfo, SignInAction } from "@shared/protocol";
import { app, refreshModels, refreshProviders, refreshSettings, rpc } from "./app";
import { terminalActions } from "./ui";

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

/** The agent CLIs this computer could use, as Settings lists them. */
export const cliProviders = () => app.providers.filter((p) => p.agentCli && !p.search);

/** Asks an installed CLI whether it's signed in, and as whom. */
export async function checkCli(id: string) {
    if (clis[id]?.checking) return;
    patch(id, { checking: true });
    try {
        const accounts = await rpc.call("accounts.list", { provider: id, refresh: true });
        const main = app.providers.find((p) => p.id === id)?.agentCli?.defaultAccount ?? "default";
        patch(id, { account: accounts.find((a) => a.id === main) ?? accounts[0] });
    } catch {
        // Unknown: its row offers the sign-in, which asks again.
        patch(id, { account: undefined });
    } finally {
        patch(id, { checking: undefined });
    }
}

/** Signed in (or usable without, on its free models) and not turned on yet: Continue can turn it on. */
export const ready = (pr: ProviderInfo) => {
    const a = clis[pr.id]?.account;
    return Boolean(pr.agentCli?.installed && !pr.configured && a && !a.invalid && (a.signedIn === true || a.free));
};

/** Whether Continue turns `pr` on: as the user set it, else on for one found signed in (a free one waits to be asked). */
export const wanted = (pr: ProviderInfo) => ready(pr) && (clis[pr.id]?.wanted ?? !clis[pr.id]?.account?.free);

export const setWanted = (id: string, on: boolean) => patch(id, { wanted: on });

/** The CLI's own sign-in: run by Cavvy where it can show it here, else in a terminal. */
export async function signIn(pr: ProviderInfo) {
    patch(pr.id, { error: undefined });
    if (!pr.agentCli?.signInHere) return void terminalActions.loginAccount?.(pr.id, "default", pr.name);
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
 * Turns on each CLI the user wants, in the order listed (the first becomes the model new sessions start on). One that
 * can't be says why on its row and is no longer wanted. True when nothing failed.
 */
export async function connectWanted(): Promise<boolean> {
    let ok = true;
    for (const pr of cliProviders().filter(wanted)) {
        patch(pr.id, { busy: "connect", error: undefined });
        try {
            await rpc.call("providers.connectCli", { provider: pr.id });
            patch(pr.id, { busy: undefined });
        } catch (e) {
            ok = false;
            patch(pr.id, { busy: undefined, wanted: false, error: message(e) });
            void checkCli(pr.id);
        }
    }
    await Promise.all([refreshProviders(), refreshModels(), refreshSettings()]).catch(() => undefined);
    return ok;
}

/** Saves a pasted API key; the provider is told from the key. Returns its provider's name, or throws why not. */
export async function addKey(key: string): Promise<string> {
    const r = await rpc.call("providers.setKey", { key });
    await Promise.all([refreshProviders(), refreshModels(), refreshSettings()]).catch(() => undefined);
    return app.providers.find((p) => p.id === r.provider)?.name ?? r.provider;
}
