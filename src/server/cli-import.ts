// Turning a Claude Code or Codex session (read by cli-sessions.ts) into a
// Cavvy session on the matching backend, and knowing which ones already are
// one. The imported conversation is stored as the session's first messages,
// marked imported (shown, never rewound to), with a lasting {t:"import"}
// record of where it came from. The backend session is set to the CLI's own,
// already synced up to those messages: the next turn resumes it natively
// (--resume, thread/resume) and nothing imported is sent again.

import { appendFileSync, lstatSync, readdirSync, realpathSync, rmSync } from "fs";
import { dirname, join, resolve } from "path";
import { cavvyHome, projectStateDir } from "../config/paths";
import { Session } from "../agent/session";
import { cliLinks, type CliLink } from "../agent/session-list";
import { sideChatsDir } from "../agent/side-chat";
import { defaultModelFrom, type ProviderListing } from "../providers/models";
import { getProvider } from "../providers/registry";
import { accountPlace } from "../providers/accounts";
import { modelRef, parseModelRef, type AssistantMessage } from "../providers/types";
import type { CliSessionEntry, CliSource, CliTranscript } from "./cli-sessions";
import { UiLog } from "./history";
import { pieces } from "./session-delete";

/** "claude-code:<id>" for a CLI session; ids compared without case. */
export function linkKey(source: string, id: string): string {
    return `${source}:${id.toLowerCase()}`;
}

const linkCache = new Map<string, { mtimeMs: number; size: number; links: CliLink[] }>();

export interface CavvyLinks {
    /** CLI sessions a Cavvy session holds (imported, or run on as its backend): to that session's id. The newest wins. */
    held: Map<string, string>;
    /** Ones Cavvy's sub-agents (Task, delegate), side chats or deleted sessions ran on: nobody's conversation to pick up. */
    subagent: Set<string>;
}

/**
 * The CLI sessions of Cavvy sessions and side chats that are gone (deleted, discarded), a `subagent` line each: they
 * were Cavvy's, so they stay out of the list to continue.
 */
const goneRecord = () => join(cavvyHome(), "gone-cli-sessions.jsonl");

/** Session files about to go (a deleted session's, a discarded side chat's): their CLI sessions are noted first. */
export function keepCliLinks(files: string[]) {
    const lines = new Set<string>();
    for (const f of files) {
        try {
            const links = cliLinks(f);
            // One imported from a terminal (and continued since) was the person's before: it can be listed again.
            const imported = new Set(links.filter((l) => l.kind === "import").map((l) => linkKey(l.provider, l.id)));
            for (const l of links) if (!imported.has(linkKey(l.provider, l.id))) lines.add(JSON.stringify({ t: "subagent", provider: l.provider, id: l.id }));
        } catch {
            // unreadable: nothing to keep
        }
    }
    try {
        if (lines.size) appendFileSync(goneRecord(), `${[...lines].join("\n")}\n`, { mode: 0o600 });
    } catch {
        // Unsaved, it's listed under Continue again: not worth failing a delete or the server's start over.
    }
}

/** A side chat about to be discarded (its folder). */
export function keepSideChatLinks(dir: string) {
    let names: string[];
    try {
        names = readdirSync(dir);
    } catch {
        return;
    }
    keepCliLinks(names.filter((n) => n.endsWith(".jsonl")).map((n) => join(dir, n)));
}

/** CLI sessions Cavvy already has, from the session files of these folders. */
export function cavvyLinks(folders: string[]): CavvyLinks {
    const dirs = new Set<string>();
    for (const f of folders) {
        dirs.add(projectStateDir(resolve(f)));
        try {
            dirs.add(projectStateDir(realpathSync(f)));
        } catch {
            // gone: its sessions are under the path as given
        }
    }
    const files: { file: string; id: string; mtimeMs: number; size: number; side?: boolean }[] = [];
    const add = (dir: string, side?: boolean) => {
        let names: string[];
        try {
            names = readdirSync(dir);
        } catch {
            return;
        }
        for (const n of names) {
            const m = /^([A-Za-z0-9_-]+)\.jsonl$/.exec(n);
            if (!m) continue;
            const file = join(dir, n);
            try {
                const st = lstatSync(file);
                if (st.isFile()) files.push({ file, id: m[1]!, mtimeMs: st.mtimeMs, size: st.size, ...(side ? { side } : {}) });
            } catch {
                // vanished
            }
        }
    };
    for (const dir of dirs) add(dir);
    // Side chats keep their files apart (a folder each, while they're open), whatever their folder.
    let sides: string[] = [];
    try {
        sides = readdirSync(sideChatsDir());
    } catch {
        // none open
    }
    for (const s of sides) add(join(sideChatsDir(), s), true);
    // And those of side chats discarded and sessions deleted since.
    try {
        const st = lstatSync(goneRecord());
        if (st.isFile()) files.push({ file: goneRecord(), id: "", mtimeMs: st.mtimeMs, size: st.size, side: true });
    } catch {
        // none yet
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const out: CavvyLinks = { held: new Map(), subagent: new Set() };
    for (const f of files) {
        let cached = linkCache.get(f.file);
        if (!cached || cached.mtimeMs !== f.mtimeMs || cached.size !== f.size) {
            let links: CliLink[] = [];
            try {
                links = cliLinks(f.file);
            } catch {
                // unreadable: nothing linked
            }
            cached = { mtimeMs: f.mtimeMs, size: f.size, links };
            linkCache.set(f.file, cached);
        }
        for (const l of cached.links) {
            const k = linkKey(l.provider, l.id);
            if (l.kind === "subagent" || f.side) out.subagent.add(k);
            else if (!out.held.has(k)) out.held.set(k, f.id);
        }
    }
    return out;
}

/**
 * The model to continue on: the CLI session's own when the provider lists it,
 * else the provider's default. Never fails: the runtime falls back again if
 * even the default can't be resolved.
 */
export function importModel(source: CliSource, cliModel: string | undefined, listings: ProviderListing[]): string {
    const listing = listings.find((l) => l.provider.id === source);
    const models = listing?.models ?? [];
    if (cliModel) {
        // Claude Code lists aliases ("opus") named with what they resolve to ("Opus (claude-opus-5-5)").
        // "default" resolves to one of them today and maybe another tomorrow: the specific alias keeps the model.
        const resolves = (x: (typeof models)[number]) => Boolean(x.name?.includes(`(${cliModel})`));
        const m = models.find((x) => x.id === cliModel) ?? models.find((x) => x.id !== "default" && resolves(x)) ?? models.find(resolves);
        if (m) return modelRef(m);
    }
    const d = models.find((x) => x.id === "default") ?? (listing ? defaultModelFrom([listing]) : undefined);
    return d ? modelRef(d) : `${source}:default`;
}

/** Write the Cavvy session for an imported conversation; returns its id. Nothing is kept open. */
export function writeImportedSession(o: { cwd: string; entry: CliSessionEntry; transcript: CliTranscript; model: string; title: string }): string {
    const { entry, transcript } = o;
    const name = getProvider(entry.source)?.name ?? entry.source;
    const modelId = parseModelRef(o.model)?.id ?? "default";
    const session = Session.create(o.cwd, { strictWrites: true });
    // The import picker reads the CLI's normal home, regardless of the default for new Cavvy chats.
    session.setAccount(entry.source, "default");
    const messages = transcript.turns.reduce((n, t) => n + 1 + (t.replies.length || t.actions.length ? 1 : 0), 0);
    try {
        session.setTitle(o.title);
        session.setModel(o.model);
        const ui = new UiLog(session.path, session.meta.id, false);
        for (const t of transcript.turns) {
            const index = session.messageCount;
            session.push({ role: "user", content: [{ type: "text", text: t.prompt }], meta: { kind: t.command ? "command" : "prompt", imported: true } });
            if (t.at) ui.write({ t: "turn", seg: 0, index, at: t.at, ...(t.end ? { end: t.end } : {}), status: "done" });
            // Laid out as Agent.recordBackendTurn stores a backend's turn: the reply, then what it did.
            const content: AssistantMessage["content"] = [];
            const reply = t.replies.join("\n\n");
            if (reply.trim()) content.push({ type: "text", text: reply });
            if (t.actions.length) {
                const more = (t.moreActions ?? 0) + Math.max(0, t.actions.length - 50);
                content.push({ type: "text", text: `[${name} used: ${t.actions.slice(0, 50).join(", ")}${more ? `, and ${more} more` : ""}]` });
            }
            if (content.length) session.push({ role: "assistant", content, provider: entry.source, model: modelId, stopReason: "end_turn" });
        }
        // The CLI has seen all of it: the next turn resumes its session with just the new prompt.
        session.setBackendSession(entry.source, entry.id, session.messageCount, accountPlace(entry.source));
        // Dedup must only see the import once all messages and the resume id are saved.
        session.setImported({ source: entry.source, id: entry.id, startedAt: entry.startedAt, importedAt: Date.now(), messages, omitted: transcript.omitted });
    } catch (e) {
        // Half an import would list as a normal session, and a retry would import it again beside it.
        // Removed while still held, so no other process takes it up in between; the write's own error is what's reported.
        for (const { live } of pieces(dirname(session.path), session.meta.id)) {
            try {
                rmSync(live, { recursive: true, force: true });
            } catch {
                // left behind; the import still failed
            }
        }
        throw e;
    } finally {
        session.release();
    }
    return session.meta.id;
}
