// The user's servers as their Mac's Cavvy manages them (src/servers/manager.ts),
// asked of the Mac: bringing one's Cavvy up to the Mac's, as the desktop does it
// (gui/src/lib/server-update.ts), and what a server lacks once it's added.

import { Alert } from "react-native";
import type { ServerCheck } from "@shared/protocol";
import { say, toast } from "../state/app";
import type { Machine } from "../state/machine";
import { Store } from "../state/store";
import { errorText } from "./data";

/** How long the Mac may take to build and send Cavvy to a server, or to add one. */
export const LONG_MS = 10 * 60_000;

/** The servers being updated from here, by name: one isn't started twice, and their rows say so. */
export const updatingServers = new Store<string[]>([]);

/** `stop`: though sessions there are working or waiting (the user said so). */
export async function updateServer(mac: Machine, name: string, stop = false, done?: () => void): Promise<void> {
    if (updatingServers.get().includes(name)) return;
    updatingServers.set((all) => [...all, name]);
    say(`Updating ${name}…`, "info", undefined, LONG_MS);
    try {
        const r = await mac.call("servers.update", { name, stop }, LONG_MS);
        if (r.status === "updated") say(r.note ?? `Updated ${name}`);
        else if (r.status === "busy") {
            toast.set(undefined);
            Alert.alert(
                `Stop work on ${name} to update?`,
                r.working ? `${r.working} ${r.working === 1 ? "session is" : "sessions are"} working there.` : `${r.waiting} ${r.waiting === 1 ? "session is" : "sessions are"} waiting for you there.`,
                [
                    { text: "Cancel", style: "cancel" },
                    { text: "Stop and update", style: "destructive", onPress: () => void updateServer(mac, name, true, done) },
                ],
            );
        } else if (r.status === "unknown-host") say(`${name}'s key is new to your Mac. Check it there.`, "error");
        else say([r.problem.message, r.problem.detail, r.problem.fix].filter(Boolean).join(" "), "error");
    } catch (e) {
        say(errorText(e), "error");
    } finally {
        updatingServers.set((all) => all.filter((x) => x !== name));
        done?.();
    }
}

/** What a server lacks, a line each: only what the user would act on (the desktop's Servers.tsx checkLines). */
export function checkLines(name: string, c: ServerCheck): string[] {
    const lines: string[] = [];
    const have = c.clis.filter((x) => x.installed);
    for (const cli of have) {
        if (cli.signedIn === false) lines.push(`${cli.product} isn't signed in. Open ${name}, then Settings → Providers.`);
        else if (cli.signedIn === true && cli.on === false) lines.push(`${cli.product} is off. Open ${name}, then Settings → Providers.`);
    }
    if (!have.length) lines.push("No agent CLI there (Claude Code, Codex). API keys work without one.");
    if (!c.git) lines.push("No git there.");
    if (!c.gh.installed) lines.push("No GitHub CLI there: pull requests need it.");
    else if (c.gh.signedIn === false) lines.push("The GitHub CLI isn't signed in there.");
    if (!c.browser) lines.push("No Chrome there: the Browser tool needs one.");
    if (!c.service) lines.push(`It won't start again after a reboot.${c.bootFix ? ` On it: ${c.bootFix}` : c.bootHere ? ` On your Mac: cavvy servers boot ${name}` : ""}`);
    return lines;
}
