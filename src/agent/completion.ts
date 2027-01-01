// The command, skill and file menus use UTF-16 offsets into the original text on all three clients.

/** The $skill being typed at the cursor (`upto`: the text before it): what follows the $, and where the $ is. */
export function skillToken(upto: string): { query: string; start: number } | undefined {
    // Lowercase only: $HOME is a shell variable.
    const m = upto.match(/(?:^|\s)\$([a-z0-9][a-z0-9:_-]*)?$/);
    if (!m) return undefined;
    const query = m[1] ?? "";
    return { query, start: upto.length - query.length - 1 };
}

export type Token = { kind: "slash" | "skill" | "mention"; query: string; start: number; end: number; words?: string };

export function completionToken(text: string, cursor: number, suggestions = true): Token | undefined {
    if (/^\/\S*$/.test(text)) return { kind: "slash", query: text.slice(1), start: 0, end: text.length };
    const upto = text.slice(0, cursor);
    const skill = skillToken(upto);
    if (skill) return { kind: "skill", ...skill, end: cursor };
    // A folder with spaces continues inside the quotes. Other words after
    // a space belong to a suggested task, never to a bare path.
    const path = upto.match(/(?:^|\s)@("[^"\n]*\/[^"\n]*|"?[^\s"]*)$/)?.[1];
    const words = suggestions && path === undefined ? upto.match(/(?:^|\s)@("?[^\s"@./]+ [^"@\n]{0,60})$/)?.[1] : undefined;
    const name = path ?? words;
    if (name === undefined) return;
    const end = cursor + Number(name.startsWith('"') && text[cursor] === '"');
    return { kind: "mention", query: name.replace(/^"/, ""), start: cursor - name.length - 1, end, words };
}

type Named = { name: string; aliases?: readonly string[] };

export function matchesName(c: Named, q: string): boolean {
    return c.name.startsWith(q) || (q.length > 1 && c.name.includes(q)) || !!c.aliases?.some((a) => a.startsWith(q));
}

/** Best prefix first for skills and terminal command names. The graphical slash menu keeps the server order. */
export function rankNames<T extends Named>(items: readonly T[], query: string, limit: number): T[] {
    const q = query.toLowerCase();
    return items.filter((c) => matchesName(c, q))
        .sort((a, b) => Number(!a.name.startsWith(q)) - Number(!b.name.startsWith(q)) || a.name.localeCompare(b.name))
        .slice(0, limit);
}

/** Keep half the rows for files even with a full resource list, unless the user named a server. */
export function withResources<F, R>(query: string, files: F[], resources: R[], limit: number): (F | R)[] {
    if (query.includes(":")) return [...resources, ...files].slice(0, limit);
    return [...files.slice(0, Math.max(limit / 2, limit - resources.length)), ...resources].slice(0, limit);
}

export const mentionOf = (path: string) => `@${/\s/.test(path) ? `"${path}"` : path}`;

export function insertName(name: string, t: Token, text: string, folder = false) {
    // Leave the cursor after a separator. Otherwise the menu would immediately
    // search again for the complete file, taking Enter away from Send.
    const space = !folder && /[ \t]/.test(text[t.end] ?? "");
    const insert = folder || space ? name : name + " ";
    const at = t.start + insert.length + Number(space) - Number(folder && insert.endsWith('"'));
    return { insert, at };
}
