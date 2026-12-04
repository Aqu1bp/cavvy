// Slash commands on the phone: the session's list (commands.list), kept per
// session so the / menu opens at once, and the commands the desktop runs in its
// own window (gui/src/lib/commands.ts clientAction), done here the phone's way.
// The rest go to the machine, as from the desktop.

import { router } from "expo-router";
import * as Clipboard from "expo-clipboard";
import type { CommandInfo } from "@shared/protocol";
import { clientAction, slashName, type ClientAction } from "../../../gui/src/lib/commands";
import { backgroundOf, stopOutcome, stopTasks } from "../../../gui/src/lib/background";
import { rowByKey, say, type OpenSession } from "../state/app";
import { serverOf } from "../sessions/last-folder";
import { remember } from "../state/draft";
import { fork } from "../control/actions";
import { latestForkAnchor } from "../../../gui/src/lib/fork";

/** A list this old is asked for again when the menu opens (a skill added meanwhile); the old one shows until then. */
const FRESH_MS = 60_000;

interface Listed {
    /** What it was listed for: the folder, the model's provider, and the MCP servers' prompts. */
    key: string;
    list: CommandInfo[];
    at: number;
}

const listed = new Map<string, Listed>();

/** The session's commands as last listed for `key`, if they were. */
export function cachedCommands(sessionKey: string, key: string): CommandInfo[] | undefined {
    const l = listed.get(sessionKey);
    return l && l.key === key ? l.list : undefined;
}

/** The session's commands, from the machine unless a fresh list for `key` is kept. */
export async function loadCommands(s: OpenSession, cwd: string, provider: string | undefined, key: string): Promise<CommandInfo[]> {
    const l = listed.get(s.key);
    if (l && l.key === key && Date.now() - l.at < FRESH_MS) return l.list;
    const list = await s.machine.call("commands.list", { cwd, ...(provider ? { provider } : {}) });
    listed.set(s.key, { key, list, at: Date.now() });
    return list;
}

/** What the desktop does in its window and the phone has no screen for yet: said to be on the Mac, and not offered. */
const ON_MAC = new Set<ClientAction>(["context"]);

/** Whether the / menu offers it: the machine's commands, and the window's that the phone does too. */
export function offered(name: string): boolean {
    const c = clientAction(`/${name}`);
    return !c || !ON_MAC.has(c.action);
}

/**
 * A command the desktop runs in its window, run here the phone's way (`true`), or said to be on the Mac (also
 * `true`: it isn't sent). `false`: the machine's to run.
 */
export function runOnPhone(s: OpenSession, text: string): boolean {
    const c = clientAction(text);
    if (!c) return false;
    const params = { key: s.key };
    const view = s.store.get().view;
    const machineParams = { id: s.machine.id };
    switch (c.action) {
        case "model":
            router.push({ pathname: "/model", params });
            return true;
        case "mode":
            router.push({ pathname: "/pick", params: { ...params, kind: "mode" } });
            return true;
        case "mcp":
            router.push({ pathname: "/mcp" as never, params: { ...params, ...(c.args.trim() ? { focus: c.args.trim() } : {}) } });
            return true;
        case "rename": {
            const title = c.args.trim();
            if (!title) router.push({ pathname: "/pick", params: { ...params, kind: "rename" } });
            else void s.machine.call("session.rename", { id: s.id, title }).catch((e: Error) => say(e.message || "Couldn't rename", "error"));
            return true;
        }
        case "new":
            // A new session starts on the machine and in the folder last used: this one's project (the folder its own worktree was made from).
            {
                const where = rowByKey(s.key)?.from ?? view?.state.cwd;
                if (where) remember(s.machine.id, where, serverOf(s.machine.hello));
            }
            router.push("/new");
            return true;
        case "rewind":
            router.push({ pathname: "/rewind" as never, params });
            return true;
        case "fork": {
            const at = latestForkAnchor(view?.turns ?? []);
            if (at) void fork(s, at);
            else say("Nothing to fork yet: send a prompt first.");
            return true;
        }
        case "export":
            void s.machine
                .call("session.export", { id: s.id })
                .then(async ({ markdown }) => {
                    await Clipboard.setStringAsync(markdown);
                    say("Copied the conversation as Markdown");
                })
                .catch((e: Error) => say(e.message || "Couldn't copy", "error"));
            return true;
        case "tasks": {
            const [verb, task] = c.args.trim().split(/\s+/);
            if (verb === "restart") {
                void s.machine.call("session.restartCli", { id: s.id }).catch((e: Error) => say(e.message || "Couldn't restart", "error"));
                return true;
            }
            if (verb === "stop") {
                // By task id (task-1, bash_2, a CLI's own), or every one still running.
                const state = view?.state;
                const one = task && task !== "all" ? task : undefined;
                if (one && !backgroundOf(state).some((t) => t.id === one && t.status === "running")) say(`No running background task ${one}`, "error");
                else
                    void stopTasks(s.machine.call.bind(s.machine) as never, s.id, state, one ? [one] : undefined).then(
                        (results) => {
                            const { message, level } = stopOutcome(results);
                            say(message, level === "warn" ? "error" : "info");
                        },
                        (e: Error) => say(e.message || "Couldn't stop it", "error"),
                    );
                return true;
            }
            router.push({ pathname: "/background" as never, params });
            return true;
        }
        case "settings":
            router.push({ pathname: "/settings/general" as never, params: machineParams });
            return true;
        case "plugins":
            router.push({ pathname: "/settings/plugins" as never, params: machineParams });
            return true;
        case "usage":
            router.push({ pathname: "/settings/usage" as never, params: machineParams });
            return true;
        case "theme":
            router.push({ pathname: "/settings/choose" as never, params: { kind: "appearance" } });
            return true;
        default:
            say(`Use /${slashName(text)} on your Mac`);
            return true;
    }
}
