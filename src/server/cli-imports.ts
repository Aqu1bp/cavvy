// Conversations made in Claude Code or Codex themselves, listed beside a folder's sessions and carried on here.
import { LEGACY } from "../config/legacy";
import { CODEX_CLIENT_NAME } from "../backends/codex-rpc";
import { Runtime, cleanTitle } from "./runtime";
import { readStore } from "./gui-store";
import { realpathSync } from "fs";
import { getProvider, readAgentConfig } from "../providers/registry";
import { redact } from "../util/redact";
import { CLI_SOURCES, listCliSessions, type CliSource, validCliId, findCliSession, readCliTranscript, type CliOrigin } from "./cli-sessions";
import { cavvyLinks, linkKey, importModel, writeImportedSession, type CavvyLinks } from "./cli-import";
import { RpcError } from "../util/rpc-error";
import { expandHome, isDir } from "./rpc/args";
import { resolve } from "path";
import type { CliSessionsList, CliSessionInfo } from "./protocol";
import type { ProviderListing } from "../providers/models";
import type { Workspace } from "./workspace";

/** What it needs of the engine. */
export interface CliImportsHost {
    afterClosing(id: string): Promise<void>;
    readonly closing: Map<string, Promise<void>>;
    readonly listings: ProviderListing[];
    openSession(id: string, toRead?: boolean): Runtime;
    remember(path: string): void;
    workspaceFor(cwd: string): Workspace;
}

export class CliImports {
    constructor(private readonly host: CliImportsHost) {}

    /** Claude Code and Codex sessions that ran in this folder, newest first, marked when already in Cavvy. */
    cliSessionsList(cwd: string): CliSessionsList {
        const p = resolve(expandHome(cwd));
        if (!isDir(p)) throw new RpcError(`${p} isn't a folder`);
        const now = Date.now();
        const links = cavvyLinks(this.aliasesOf(p, []));
        const listings = CLI_SOURCES.map((source) => ({ source, ...listCliSessions(source, p, { sort: (id, origin) => sortCliSession(links, source, id, origin) }) }));
        const sessions: CliSessionInfo[] = listings
            .flatMap((l) => [...l.sessions, ...l.held])
            .map((s) => ({
                source: s.source,
                id: s.id,
                title: redact(s.title),
                startedAt: s.startedAt,
                updatedAt: s.updatedAt,
                messages: s.messages,
                partial: s.partial,
                ...(s.model ? { model: redact(s.model) } : {}),
                ...(links.held.has(linkKey(s.source, s.id)) ? { cavvyId: links.held.get(linkKey(s.source, s.id)) } : {}),
                recent: now - s.updatedAt < RECENT_CLI_MS,
            }))
            .sort((a, b) => b.updatedAt - a.updatedAt);
        return {
            sources: listings.map((l) => ({ source: l.source, name: getProvider(l.source)?.name ?? l.source, enabled: Boolean(readAgentConfig(l.source)), more: l.more, moreInCavvy: l.moreHeld })),
            sessions,
        };
    }

    /**
     * Paths that are this folder, under which Cavvy may have kept its sessions:
     * as given, as the CLI sessions recorded it, and recent projects that are the
     * same folder by another path (/tmp and /private/tmp).
     */
    private aliasesOf(p: string, recorded: string[]): string[] {
        const real = (x: string) => {
            try {
                return realpathSync(x);
            } catch {
                return resolve(x);
            }
        };
        const target = real(p);
        const recent = (readStore().recent ?? []).map((r) => r.path).filter((x) => real(x) === target);
        return [...new Set([p, ...recorded, ...recent])];
    }

    private importing = new Map<string, Promise<Runtime>>();

    /**
     * A Cavvy session for a Claude Code or Codex session of this folder: the
     * one that already holds it, else a new one on the matching backend with
     * the conversation so far, opened. Two requests for the same one share the work.
     */
    async importCliSession(cwd: string, source: unknown, id: unknown): Promise<Runtime> {
        if (!CLI_SOURCES.includes(source as CliSource)) throw new RpcError("source must be claude-code or codex");
        if (!validCliId(id)) throw new RpcError("That isn't a Claude Code or Codex session id");
        const p = resolve(expandHome(cwd));
        if (!isDir(p)) throw new RpcError(`${p} isn't a folder`);
        const key = linkKey(source as CliSource, id);
        const running = this.importing.get(key);
        if (running) return running;
        const work = (async () => this.importNow(p, source as CliSource, id))();
        this.importing.set(key, work);
        try {
            return await work;
        } finally {
            this.importing.delete(key);
        }
    }

    private async importNow(p: string, source: CliSource, id: string): Promise<Runtime> {
        const name = getProvider(source)?.name ?? source;
        // Only a session a listing of this folder shows: no path is made from the id.
        const entry = findCliSession(source, p, id);
        if (!entry) throw new RpcError(`No ${name} session ${id} in ${p}`, "not_found");
        const links = cavvyLinks(this.aliasesOf(p, [entry.cwd]));
        // One that isn't offered (a run of Cavvy's own, another program's, a copy) isn't imported either.
        if (sortCliSession(links, source, entry.id, entry) === "hidden") throw new RpcError(`No ${name} session ${id} in ${p}`, "not_found");
        const existing = links.held.get(linkKey(source, entry.id));
        if (existing) {
            while (this.host.closing.has(existing)) await this.host.afterClosing(existing);
            const rt = this.host.openSession(existing);
            await rt.ready.catch(() => undefined);
            return rt;
        }
        if (!readAgentConfig(source)) throw new RpcError(`Turn on ${name} in Settings → Providers`, "provider_off");
        // The folder it ran in, as this one names it (the listing matched them by real path): the
        // trust asked about and given is for this path, and the CLI, started here, sees the real one.
        const folder = p;
        // The trust check comes first: nothing is written for a folder that can't be opened.
        this.host.workspaceFor(folder);
        const transcript = readCliTranscript(entry);
        if (!transcript.turns.length) throw new RpcError(`That ${name} session has no messages to import`);
        const model = importModel(source, transcript.model ?? entry.model, this.host.listings);
        const sid = writeImportedSession({ cwd: folder, entry, transcript, model, title: cleanTitle(redact(entry.title)) });
        this.host.remember(folder);
        const rt = this.host.openSession(sid);
        await rt.ready.catch(() => undefined);
        return rt;
    }
}

/**
 * A CLI session in the list: one Cavvy holds is listed apart; one Cavvy's
 * sub-agents ran on is left out, as is one a program started that no session
 * holds (Cavvy's from before its runs were recorded, or from another Cavvy
 * home), and Codex Desktop's copy of a Claude Code conversation.
 */
export function sortCliSession(links: CavvyLinks, source: CliSource, id: string, origin: CliOrigin): "new" | "held" | "hidden" {
    const k = linkKey(source, id);
    if (links.held.has(k)) return "held";
    if (links.subagent.has(k)) return "hidden";
    // Threads Cavvy started, or Harness did under its own name, are its own sessions already.
    if (source === "codex" && (origin.originator === CODEX_CLIENT_NAME || origin.originator === LEGACY.codexClient)) return "hidden";
    // Claude Code says a program drove it ("sdk-cli": Cavvy, or another app on Claude Code's SDK), not a person.
    if (source === "claude-code" && origin.entrypoint?.startsWith("sdk-")) return "hidden";
    // Imported from Claude Code and not continued in Codex: the conversation is Claude Code's.
    if (source === "codex" && origin.copy) return "hidden";
    return "new";
}

/** A CLI session changed this recently may still be open in a terminal. */
export const RECENT_CLI_MS = 2 * 60_000;
