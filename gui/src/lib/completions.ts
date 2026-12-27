// The same menu in the message box on both clients. String offsets are UTF-16,
// as in a textarea's selection and the phone's text field.
import type { CommandInfo, McpResourceInfo, SuggestionMatch } from "@shared/protocol";
import { tagText } from "../../../src/agent/suggestion-tags";
import { matchSkills, skillToken } from "./commands";

export type MenuItem = { kind: "command"; cmd: CommandInfo; mention?: boolean } | { kind: "file"; path: string } | { kind: "resource"; res: McpResourceInfo } | { kind: "task"; task: SuggestionMatch };
export type MenuStatus = "loading" | "empty" | "error" | "no-skills" | "commands-error";
export type Token = { kind: "slash" | "skill" | "mention"; query: string; start: number; end: number; words?: string };

export function completionToken(text: string, cursor: number): Token | undefined {
    if (/^\/\S*$/.test(text)) return { kind: "slash", query: text.slice(1), start: 0, end: text.length };
    const upto = text.slice(0, cursor);
    const skill = skillToken(upto);
    if (skill) return { kind: "skill", ...skill, end: cursor };
    // A folder with spaces continues inside the quotes. Other words after
    // a space belong to a suggested task, never to a bare path.
    const path = upto.match(/(?:^|\s)@("[^"\n]*\/[^"\n]*|"?[^\s"]*)$/)?.[1];
    const words = path === undefined ? upto.match(/(?:^|\s)@("?[^\s"@./]+ [^"@\n]{0,60})$/)?.[1] : undefined;
    const name = path ?? words;
    if (name === undefined) return;
    const end = cursor + Number(name.startsWith('"') && text[cursor] === '"');
    return { kind: "mention", query: name.replace(/^"/, ""), start: cursor - name.length - 1, end, words };
}

export function commandItems(t: Token, commands: CommandInfo[]): MenuItem[] {
    const skill = t.kind === "skill", q = t.query.toLowerCase();
    const list = skill ? matchSkills(commands, q) : commands.filter((c) => c.name.startsWith(q) || (q.length > 1 && c.name.includes(q))).slice(0, 100);
    if (list.length === 1 && list[0]!.name === t.query) return [];
    return list.map((cmd) => ({ kind: "command", cmd, mention: skill }));
}

export function mentionItems(query: string, paths: string[], tasks: SuggestionMatch[], resources: McpResourceInfo[]): MenuItem[] {
    const files = paths.map((path) => ({ kind: "file" as const, path }));
    const res = resources.map((res) => ({ kind: "resource" as const, res }));
    // Reserve space for resources even when the file list was full.
    const lead = paths[0]?.split("/").at(-1)?.toLowerCase().includes(query.toLowerCase()) ? 4 : 0;
    const both = [...files.slice(0, lead), ...tasks.slice(0, 4).map((task) => ({ kind: "task" as const, task })), ...files.slice(lead)];
    return query.includes(":") ? [...res, ...both].slice(0, 12) : [...both.slice(0, Math.max(6, 12 - res.length)), ...res].slice(0, 12);
}

export function narrowMentions(token: Token, rows: MenuItem[]) {
    if (token.words) return rows.filter((m) => m.kind === "task");
    const q = token.query.toLowerCase();
    const matches = rows.filter((m) => {
        if (m.kind !== "file") return true;
        const path = m.path.toLowerCase();
        let at = 0;
        for (const c of q) {
            at = path.indexOf(c, at);
            if (at < 0) return false;
            at += c.length;
        }
        return true;
    });
    return matches.length < rows.length && matches.some((m) => m.kind === "file") ? matches : rows;
}

export const mentionOf = (path: string) => `@${/\s/.test(path) ? `"${path}"` : path}`;

/** Just the edit. A long draft doesn't cross the bridge again for each row. */
export function completionEdit(item: MenuItem, t: Token, text: string) {
    const folder = item.kind === "file" && item.path.endsWith("/");
    const name = item.kind === "file" ? mentionOf(item.path)
        : item.kind === "task" ? tagText(item.task.title)
        : item.kind === "resource" ? "@" + item.res.mention
        : (item.mention ? "$" : "/") + item.cmd.name;
    // Leave the cursor after a separator. Otherwise the menu would immediately
    // search again for the complete file, taking Enter away from Send.
    const space = !folder && /[ \t]/.test(text[t.end] ?? "");
    const insert = folder || space ? name : name + " ";
    const at = t.start + insert.length + Number(space) - Number(folder && insert.endsWith('"'));
    return { insert, at };
}

export interface CompletionSource {
    key: string;
    remote: boolean;
    commands?: () => Promise<CommandInfo[]>;
    files: (query: string) => Promise<string[]>;
    tasks: (query: string) => Promise<SuggestionMatch[]>;
    resources?: (query: string) => Promise<McpResourceInfo[]>;
}

export type CommandCache = Map<string, { list: CommandInfo[]; at: number }>;
type Reply = { items: MenuItem[]; status?: MenuStatus; resources?: boolean };

/** Replacing the source or dismissing the menu supersedes every pending
 * result. The desktop also uses the command list to highlight the draft. */
export function createCompletions(options: {
    show: (reply: Reply) => void;
    known?: (list: CommandInfo[]) => void;
    cache?: CommandCache;
    /** Delay every burst for a local index, or pace only overlapping lookups on a link. */
    mode: "debounce" | "pace";
}) {
    let source: CompletionSource | undefined;
    let commands: CommandInfo[] | undefined, loading = false;
    let token: Token | undefined, rows: MenuItem[] = [];
    let noTask: { start: number; words: string; until: number } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined, slow: typeof timer;
    let version = 0, flight: number | undefined, started = 0, typed = 0;

    function show(items: MenuItem[] = [], status?: MenuStatus, resources?: boolean) {
        rows = items;
        options.show({ items, status, resources });
    }
    function names(t: Token) {
        const items = commandItems(t, commands ?? []);
        const none = t.kind === "skill" && !t.query && !t.start && commands && !commands.some((c) => c.skill);
        show(items, none ? "no-skills" : undefined);
    }
    async function load(at: CompletionSource) {
        if (!at.commands || loading) return;
        loading = true;
        try {
            const list = await at.commands();
            if (source !== at) return;
            commands = list;
            if (options.cache) {
                const now = Date.now();
                for (const [key, v] of options.cache) if (now - v.at >= 60_000) options.cache.delete(key);
                options.cache.set(at.key, { at: now, list });
            }
            options.known?.(list);
            if (token && token.kind !== "mention") names(token);
        } catch {
            if (source === at && !commands && token && token.kind !== "mention") show([], "commands-error");
        } finally {
            if (source === at) loading = false;
        }
    }

    async function search(at: CompletionSource, t: Token) {
        const request = flight = version;
        started = performance.now();
        const { query, words } = t;
        const resources = !words && query ? at.resources : undefined;
        try {
            const [files, tasks, res] = await Promise.all([
                words ? [] : at.files(query),
                query ? at.tasks(query).catch(() => []) : [],
                resources ? resources(query).catch(() => []) : [],
            ]);
            if (version !== request) return;
            clearTimeout(slow);
            if (words && !tasks.length) noTask = { start: t.start, words, until: Date.now() + 10_000 };
            const items = mentionItems(query, files, tasks, res);
            show(items, items.length || words ? undefined : "empty", !!resources);
        } catch {
            if (version !== request) return;
            clearTimeout(slow);
            show([], "error");
        } finally {
            if (flight === request) flight = undefined;
        }
    }
    function cancel() {
        version++;
        token = undefined;
        clearTimeout(timer);
        clearTimeout(slow);
    }
    function dismiss() {
        cancel();
        show();
    }
    function connect(next: CompletionSource | undefined) {
        if (source?.key === next?.key) return false;
        dismiss();
        source = next;
        noTask = flight = undefined;
        const cached = next && options.cache?.get(next.key);
        commands = cached && Date.now() - cached.at < 60_000 ? cached.list : undefined;
        loading = false;
        options.known?.([]);
        if (next && options.known) void load(next);
        return true;
    }
    function update(t?: Token, refresh = true) {
        const at = source;
        if (!t || !at) return dismiss();
        if (t.words && noTask?.start === t.start && t.words.startsWith(noTask.words) && noTask.until > Date.now()) return dismiss();
        const keep = t.kind === "mention" && token?.kind === "mention" && t.start === token.start;
        cancel();
        token = t;
        if (t.kind !== "mention") {
            if (!at.commands) return dismiss();
            // The phone keeps this list across menu lifetimes. Re-entering /
            // or $ within a minute shouldn't cost another server round trip.
            const cached = options.cache?.get(at.key);
            if (!commands || (refresh && !t.query && (!cached || Date.now() - cached.at >= 60_000))) void load(at);
            return names(t);
        }
        show(keep ? (at.remote || t.words ? narrowMentions(t, rows) : rows) : []);
        if (!rows.length && !t.words) slow = setTimeout(() => show([], "loading"), 180);
        // On a link, start at once. Coalesce only rapid keys while waiting
        // for a reply. A continuous burst gets an update every 150 ms, and
        // the last key never waits behind a network round trip.
        const now = performance.now();
        const burst = flight !== undefined && now - typed < 60;
        typed = now;
        const delay = options.mode === "debounce" ? 60 : burst ? Math.min(60, 150 - (now - started)) : 0;
        if (delay > 0) timer = setTimeout(() => void search(at, t), delay);
        else void search(at, t);
    }
    return { connect, update, dismiss, active: () => token !== undefined, dispose: () => { cancel(); source = undefined; } };
}
