/** A piece of a highlighted command: `cls` is its kind (f command, t flag, s string, k operator, c comment, hd heredoc body). */
export type ShellToken = { text: string; cls?: "f" | "t" | "s" | "k" | "c" | "hd" };

const TOKEN = /(#.*$)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|(&&|\|\||[|;]|<<-?|>>?|2>&1)|(\s--?[\w-]+(?:=\S+)?)|([^\s'"|;&<>]+)|(\s+)|(.)/g;

/**
 * A small shell highlighter: the command words (the first of each pipeline stage), flags, strings, operators
 * and comments; a heredoc's body is one kind, whole, up to its end word. Concatenated, the tokens are `src`.
 */
export function highlightShell(src: string): ShellToken[] {
    const out: ShellToken[] = [];
    let inDoc: string | undefined;
    src.split("\n").forEach((line, i) => {
        if (i > 0) out.push({ text: "\n" });
        if (inDoc !== undefined) {
            out.push({ text: line, cls: "hd" });
            if (line.trim() === inDoc) inDoc = undefined;
            return;
        }
        const doc = /<<-?\s*['"]?(\w+)['"]?/.exec(line);
        if (doc) inDoc = doc[1];
        let cmdNext = true;
        for (const m of line.matchAll(TOKEN)) {
            const [all, comment, str, op, flag, word] = m;
            if (comment) out.push({ text: comment, cls: "c" });
            else if (str) {
                cmdNext = false;
                out.push({ text: str, cls: "s" });
            } else if (op) {
                // After a pipe or a separator comes another command; after a redirection, its target.
                cmdNext = op !== "<<" && op !== "<<-" && !op.startsWith(">") && op !== "2>&1";
                out.push({ text: op, cls: "k" });
            } else if (flag) out.push({ text: flag, cls: "t" });
            else if (word) {
                // An assignment before the command (FOO=1 bun test) isn't the command.
                const assign = /^\w+=/.test(word);
                out.push(cmdNext && !assign ? { text: word, cls: "f" } : { text: word });
                if (!assign) cmdNext = false;
            } else out.push({ text: all });
        }
    });
    // Neighbours of no kind merge: fewer nodes for the same text.
    return out.reduce<ShellToken[]>((acc, t) => {
        const last = acc.at(-1);
        if (last && !last.cls && !t.cls) last.text += t.text;
        else acc.push({ ...t });
        return acc;
    }, []);
}

/** Highlighted tokens split after the first line: that line's, then the rest's (from its newline on). */
export function firstLine(tokens: ShellToken[]): [ShellToken[], ShellToken[]] {
    const i = tokens.findIndex((t) => t.text.includes("\n"));
    if (i < 0) return [tokens, []];
    const t = tokens[i]!;
    const at = t.text.indexOf("\n");
    const head = at ? [...tokens.slice(0, i), { ...t, text: t.text.slice(0, at) }] : tokens.slice(0, i);
    return [head, [{ ...t, text: t.text.slice(at) }, ...tokens.slice(i + 1)]];
}
