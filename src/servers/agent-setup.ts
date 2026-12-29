// What ServerKey, ServerAdd and ServerRemove (src/tools/server-tools.ts) do
// on this machine: Cavvy's own connection and Cavvy's own processes, which
// reach the user's SSH setup and their provider's sign-in where an agent's
// shell may not. The same code behind the desktop app's Add server… does the
// adding (ServerLinks), so a server an agent adds shows up like any other.

import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { signedOutIn, signInRecipes } from "../agent/sign-in-recipes";
import type { Settings } from "../config/settings";
import { teardownCommandError, type ServerSetup } from "../tools/server-tools";
import { bootHelp, serverNeeds } from "./readiness";
import { childEnv } from "../util/env";
import { runBounded } from "../util/run-bounded";
import { redact } from "../util/redact";
import { expectHostKey, forgetScript, forgetServerKey, freshKey, knownHostLines, madeKey, makeServerKey, serverKeysDir, setKnownHostLines } from "./keys";
import type { ServerLinks } from "./manager";
import { hostOf, ssh, SshError } from "./ssh";
import { getServer, listServers, saveServer, ServerError, type ServerEntry } from "./store";

/** How long a machine just created gets to start and run its start-up script, and how often it's tried. */
export const setupTiming = {
    readyMs: 6 * 60_000,
    /** For what the start-up script installs after the sign-in works (git, the CLIs). */
    settledMs: 8 * 60_000,
    everyMs: 5000,
    /** One teardown command. */
    teardownMs: 10 * 60_000,
};

const wait = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
        const t = setTimeout(done, ms);
        function done() {
            clearTimeout(t);
            signal.removeEventListener("abort", done);
            resolve();
        }
        signal.addEventListener("abort", done, { once: true });
    });

/**
 * Waits until the new machine lets Cavvy in with the key made for it, showing the identity made for it. Until its
 * start-up script has run it refuses the key, or shows the identity its image came with: both mean "not yet".
 */
async function ready(e: ServerEntry, signal: AbortSignal, progress: (text: string) => void) {
    const until = Date.now() + setupTiming.readyMs;
    let last = "";
    progress(`Waiting for ${e.name} to start`);
    for (;;) {
        if (signal.aborted) throw new ServerError("Stopped.");
        try {
            await ssh(e, "true", { timeoutMs: 30_000, signal });
            return;
        } catch (err) {
            if (signal.aborted) throw new ServerError("Stopped.");
            // What waiting can't fix: no ssh here, or a key of ours that can't be used.
            if (err instanceof SshError && ["no-ssh", "identity", "passphrase"].includes(err.kind)) throw err;
            last = err instanceof Error ? err.message : String(err);
        }
        if (Date.now() > until) throw new ServerError(`${e.name} didn't let Cavvy in within ${Math.round(setupTiming.readyMs / 60_000)} minutes (${last}). Check that it's running, that port 22 is open to this machine, that the address and the login user are right, and that the start-up script was passed as its user data.`);
        await wait(setupTiming.everyMs, signal);
    }
}

/** What the start-up script installs, in its order, and how to tell each is there. */
const INSTALLS: [name: string, there: string][] = [
    ["git", "command -v git"],
    ["GitHub's CLI", "command -v gh"],
    ["Node", "command -v node"],
    ["Codex", "command -v codex"],
    ["Claude Code", "command -v claude || test -x ~/.local/bin/claude"],
];
const INSTALLED = `${INSTALLS.map(([, there], i) => `{ ${there}; } >/dev/null 2>&1 && echo ${i}`).join("; ")}; test -e /var/lib/cavvy-setup-done && echo done; true`;

/**
 * Waits, for a while, for the start-up script to finish installing what agents use, saying what's still to come.
 * Not finishing isn't a failure: Cavvy says what's missing.
 */
async function settled(e: ServerEntry, signal: AbortSignal, progress: (text: string) => void) {
    const until = Date.now() + setupTiming.settledMs;
    let said = "";
    const say = (text: string) => {
        if (text !== said) progress((said = text));
    };
    const all = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]!);
    say(`Installing ${all(INSTALLS.map(([name]) => name))} on ${e.name}`);
    while (!signal.aborted && Date.now() < until) {
        const have = await ssh(e, INSTALLED, { timeoutMs: 30_000, signal }).then((r) => r.stdout.split("\n").map((l) => l.trim()), () => undefined);
        if (have?.includes("done")) return;
        if (have) {
            const left = INSTALLS.filter((_, i) => !have.includes(String(i))).map(([name]) => name);
            say(left.length ? `Installing ${all(left)} on ${e.name}` : `Finishing the install on ${e.name}`);
        }
        await wait(setupTiming.everyMs, signal);
    }
}

/** Memory under which Cavvy and an agent CLI don't fit (measured: a 512 MB machine killed both while it installed). */
const SMALL_KB = 900_000;

/** `aws ec2 release-hosts` exits 0 even when a host isn't released (still in use, or within its minimum): it lists those as Unsuccessful. */
const releasesHosts = (argv: string[]) => argv[0] === "aws" && argv[1] === "ec2" && argv[2] === "release-hosts";

/** The hosts a release-hosts command names: `--host-ids a b` or `--host-ids=a`. */
function hostIds(argv: string[]): string[] {
    const ids: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i]!.startsWith("--host-ids=")) ids.push(argv[i]!.slice("--host-ids=".length));
        else if (argv[i] === "--host-ids") for (let j = i + 1; j < argv.length && !argv[j]!.startsWith("-"); j++) ids.push(argv[j]!);
    }
    return ids;
}

/** Whether its JSON answer says every host it named was released: anything else isn't taken as released. */
function released(out: string, ids: string[]): boolean {
    try {
        const r = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)) as { Successful?: unknown; Unsuccessful?: unknown };
        return ids.length > 0 && Array.isArray(r.Unsuccessful) && !r.Unsuccessful.length && Array.isArray(r.Successful) && ids.every((id) => (r.Successful as unknown[]).includes(id));
    } catch {
        return false;
    }
}

/** Runs one teardown command: Cavvy's own process, with arguments only. `missing`: its CLI isn't installed here. */
async function runTeardown(argv: string[], signal: AbortSignal): Promise<{ code: number; out: string; missing?: boolean }> {
    const bin = Bun.which(argv[0]!, { PATH: process.env.PATH ?? "" });
    if (!bin) return { code: 127, out: "", missing: true };
    const hosts = releasesHosts(argv);
    // Its only options are ones that leave the answer whole (teardownCommandError): asked for as JSON, whatever the user's config prints.
    const args = hosts ? [...argv.slice(1), "--output", "json"] : argv.slice(1);
    // In a folder of its own, with nothing in it: no word of the command can name a file of the user's.
    const cwd = mkdtempSync(join(tmpdir(), "cavvy-teardown-"));
    try {
        // Stopped, or at its limit, it ends with whatever it started: a CLI that's a wrapper doesn't delete on behind a "stopped".
        const r = await runBounded([bin, ...args], { cwd, env: childEnv(), timeoutMs: setupTiming.teardownMs, signal });
        return hosts && r.code === 0 && !released(r.out, hostIds(argv)) ? { ...r, code: 1 } : r;
    } finally {
        rmSync(cwd, { recursive: true, force: true });
    }
}

const tail = (text: string) => redact(text).trim().split("\n").slice(-6).join("\n").slice(-600);

export function serverSetup(o: { links(): Promise<ServerLinks>; settings(): Settings }): ServerSetup {
    return {
        async get(name) {
            const s = getServer(name);
            return s && { destination: s.destination, ...(s.cloud ? { cloud: s.cloud } : {}) };
        },
        names: async () => listServers().map((s) => s.name),
        async makeKey(name) {
            if (getServer(name)) throw new ServerError(`There's already a server named ${name}.`);
            return { userDataFile: (await makeServerKey(name)).userDataFile };
        },
        hasKey: async (name) => freshKey(name) && !getServer(name),
        async add(spec, { signal, progress, trust }) {
            const links = await o.links();
            const key = getServer(spec.name) ? undefined : madeKey(spec.name);
            // A server Cavvy made a key for signs in with that one: another named here would be shown, then not used.
            if (key && spec.identityFile) throw new ServerError(`Cavvy has its own key for ${spec.name}: add it without identity_file.`);
            // Just created: it's still starting. (A key from before, for one forgotten and now put back, signs in at once.)
            const fresh = Boolean(key) && freshKey(spec.name);
            let draft: { name: string; destination: string; port?: number; identityFile?: string; knownHostsFile?: string; cloud?: ServerEntry["cloud"] } = { name: spec.name, destination: spec.address, port: spec.port, ...(spec.identityFile ? { identityFile: spec.identityFile } : {}), cloud: spec.cloud };
            const host = spec.address.slice(spec.address.lastIndexOf("@") + 1);
            // What Cavvy's list said that address shows, to put back if this doesn't work out.
            const had = key ? knownHostLines(host, spec.port) : [];
            let r: Awaited<ReturnType<ServerLinks["add"]>>;
            try {
                if (key) {
                    // The address is the agent's word: one that's another server's would have that server refused as changed.
                    const taken = listServers().find((s) => s.name !== spec.name && hostOf(s) === host && (s.port ?? 22) === (spec.port ?? 22));
                    if (taken) throw new ServerError(`${host} is the address of ${taken.name}, one of the user's servers already.`);
                    // The identity made for it is the only one this address may show: no question to ask.
                    draft = { ...draft, identityFile: key.identityFile, knownHostsFile: expectHostKey(spec.name, host, spec.port) };
                    if (fresh) await ready({ ...draft, addedAt: "" } as ServerEntry, signal, progress);
                }
                r = await links.add(draft, undefined, progress);
                if (r.status === "unknown-host") {
                    if (!(await trust(r.unknown.host, r.unknown.fingerprints))) throw new ServerError(`The user didn't trust ${r.unknown.host}'s key.`);
                    r = await links.add(draft, links.trust(spec.name, r.unknown.fingerprints), progress);
                }
                if (r.status === "unknown-host") throw new ServerError(`${r.unknown.host} showed another key than the one the user trusted.`);
                if (r.status === "failed") throw new ServerError([r.problem.message, r.problem.detail, r.problem.fix].filter(Boolean).join(" "));
            } catch (e) {
                if (draft.knownHostsFile) setKnownHostLines(host, spec.port, had);
                throw e;
            }
            // The start-up script did its part: it holds a private key, so it goes.
            forgetScript(spec.name);
            const entry = getServer(spec.name)!;
            if (fresh) await settled(entry, signal, progress);
            const lacks: string[] = [];
            progress(`Checking what ${spec.name} has`);
            // Too little memory is why agents there get killed: said before the user finds out.
            const kb = await ssh(entry, "awk '/MemTotal/ { print $2 }' /proc/meminfo", { timeoutMs: 30_000, signal }).then((r) => Number(r.stdout.trim()), () => NaN);
            if (kb > 0 && kb < SMALL_KB) lacks.push(`memory (${Math.round(kb / 1024)} MB: Cavvy with an agent CLI needs about 1 GB, so agents there may be stopped for want of it)`);
            try {
                const c = await links.check(spec.name);
                const needs = serverNeeds(c);
                for (const cli of needs.install) lacks.push(`${cli.product} (${cli.install})`);
                if (needs.git) lacks.push("git");
                if (needs.github === "install") lacks.push("the GitHub CLI (gh), for pull requests");
                const fix = bootHelp(c);
                if (fix?.there) lacks.push(`Cavvy there won't come back after a reboot until an administrator runs \`${fix.there}\``);
                else if (fix?.here) lacks.push(`Cavvy there won't come back after a reboot until the user runs \`cavvy servers boot ${spec.name}\` in a terminal on their own computer`);
            } catch {
                // It's added; what it lacks is found out when it's next looked at.
            }
            return { ...(r.note ? { note: r.note } : {}), lacks };
        },
        async copy(name) {
            return (await (await o.links()).copy(name)).took;
        },
        async remove(name, { signal, progress, signIn }) {
            const entry = getServer(name);
            if (!entry) throw new ServerError(`No server is called ${name}.`);
            const recipes = signInRecipes(o.settings().signIns);
            const left = [...(entry.cloud?.teardown ?? [])];
            // As when they were recorded: what's run is still only what may be.
            for (const argv of left) {
                const no = teardownCommandError(argv, o.settings().signIns);
                if (no) throw new ServerError(`${no} Nothing was deleted.`);
            }
            while (left.length) {
                const argv = left[0]!;
                progress(`Running ${argv.join(" ")}`);
                let r = await runTeardown(argv, signal);
                if (r.missing) throw new ServerError(`\`${argv[0]}\` isn't installed on this machine, so \`${argv.join(" ")}\` didn't run. Nothing was deleted by it.`);
                // Its CLI is signed out: the user is asked, and the same command goes again.
                const out = r.code !== 0 && !signal.aborted ? signedOutIn(r.out, recipes, argv[0]!) : undefined;
                if (out) {
                    if (!(await signIn(out.id))) throw new ServerError(`${out.name} isn't signed in on this machine, so \`${argv.join(" ")}\` didn't run. Call ServerRemove again once it is.`);
                    r = await runTeardown(argv, signal);
                }
                if (r.code === 0) {
                    // Done for good, whatever happens next (an interruption too): a later try starts after it, not at a resource that's no longer there.
                    left.shift();
                    const { teardown: _, ...rest } = entry.cloud!;
                    saveServer({ ...entry, cloud: left.length ? { ...rest, teardown: left } : rest });
                }
                if (signal.aborted) throw new ServerError("Stopped part way: check what's left with the provider's CLI.");
                if (r.code !== 0) throw new ServerError(`\`${argv.join(" ")}\` failed:\n${tail(r.out) || `exit ${r.code}`}\nIf what it deletes is already gone, tell the user: they can forget ${name} in Servers, which deletes nothing.`);
            }
            progress(`Removing ${name} from Cavvy`);
            await (await o.links()).remove(name);
            // The machine is gone, so its keys are of no use. (One that's only forgotten keeps them: it can be put back.)
            if (entry.cloud?.teardown?.length && entry.identityFile?.startsWith(serverKeysDir())) forgetServerKey(name, hostOf(entry), entry.port);
        },
    };
}
