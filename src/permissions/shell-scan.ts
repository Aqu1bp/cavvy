// Reads a shell command line into its commands: words, operators, redirections and here-documents, and what in it
// can't be known without running it. A character at a time, as the shell does (Scanner).

export interface SimpleCommand {
    text: string;
    argv: string[];
    /** The operator before it (none for the first), including case terminators. */
    after?: string;
    /**
     * A redirection on it that the shell can fail on before it runs: any but
     * output to /dev/null and copies onto stdout or stderr (`2>&1`, `>&2`).
     * Input (`< f`, `<&9`), files (`> f`, `>/dev/stdout`), closes (`2>&-`)
     * and other descriptors (`>&3`) all count.
     */
    redirectMayFail?: true;
    /**
     * Indexes of the words with a glob whose first character isn't known: it starts with the
     * unquoted `*`, `?` or `[` (after nothing but empty quotes, `""*`) or with an expansion
     * (`$e*`, with e empty). Their expansion can be anything, `-v` too.
     */
    globStart?: number[];
    /** Indexes of the words with a `$` expansion in them (not in single quotes): what they'll be isn't known. */
    expands?: number[];
    /** Indexes of the words with an unquoted `*`, `?` or `[` anywhere: they can become any number of words. */
    globbed?: number[];
    /** Where each argv word is in the command line: [start, end) of its raw text, quotes included. */
    spans: [number, number][];
    /** Literal stdin supplied by a here-document or here-string (discovery view only). */
    stdinScripts?: string[];
}

export interface CommandAnalysis {
    commands: SimpleCommand[];
    /** $(...), backticks, <(...) etc. Can't be analysed statically. */
    hasSubstitution: boolean;
    /** Output redirection to a file (not /dev/null or a fd). */
    writesFiles: boolean;
    /** Parse trouble (unbalanced quotes). */
    unparsable: boolean;
    /**
     * Expansions we don't model and that can run code or change the words:
     * unquoted parentheses (zsh glob qualifiers `*(e:cmd:)`, `=(cmd)`,
     * subshells, extglob), brace expansion (`{-o,out}`), `$[...]` arithmetic,
     * and `${...}` with flags or operators (zsh `${(e)x}`, bash `${x@P}`).
     */
    unsafeExpansion: boolean;
    /** Targets of `>` / `>>` / `>|` / `>&file` redirections, quotes removed. */
    redirects: string[];
    /** The operator after the last command, if the line ends with one (`cmd &`). */
    trailing?: string;
    /**
     * A here-document (`<<EOF`). analyzeCommand's commands are those of both
     * readings: its lines taken as data up to the delimiter, as the shell does,
     * and split as if they were commands (shellCommands has the first alone).
     */
    heredoc?: true;
    /** A here-document whose delimiter never comes: the rest of the line is its data. */
    heredocOpen?: true;
    /** Where the here-documents' data lines are, without their delimiter lines: [start, end) (shell reading only). */
    heredocBodies?: [number, number][];
    /** A command of redirections alone, which isn't in `commands`. */
    bareRedirect?: true;
}

const ANSI_C_SIMPLE: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };

/**
 * Decode an ANSI-C quoted string (`$'...'`, bash and zsh) whose body starts
 * at `start`. Returns the text and the index of the closing quote
 * (cmd.length when unterminated).
 */
function ansiC(cmd: string, start: number): [string, number] {
    let out = "";
    let i = start;
    for (; i < cmd.length; i++) {
        const c = cmd[i]!;
        if (c === "'") break;
        if (c !== "\\" || i + 1 >= cmd.length) {
            out += c;
            continue;
        }
        const e = cmd[++i]!;
        const hex = (max: number) => cmd.slice(i + 1).match(new RegExp(`^[0-9a-fA-F]{1,${max}}`))?.[0];
        if (e in ANSI_C_SIMPLE) out += ANSI_C_SIMPLE[e];
        else if (/[0-7]/.test(e)) {
            const m = cmd.slice(i).match(/^[0-7]{1,3}/)![0];
            out += String.fromCharCode(parseInt(m, 8) & 0xff);
            i += m.length - 1;
        } else if (e === "x" || e === "u" || e === "U") {
            const m = hex(e === "x" ? 2 : e === "u" ? 4 : 8);
            if (m) {
                out += String.fromCodePoint(Math.min(parseInt(m, 16), 0x10ffff));
                i += m.length;
            } else out += "\\" + e;
        } else if (e === "c" && i + 1 < cmd.length) out += String.fromCharCode(cmd.charCodeAt(++i) & 0x1f);
        else out += "\\" + e;
    }
    return [out, i];
}

/** `${NAME}`, `${1}`, `${#NAME}`, `${?}`... at `i` (pointing at `$`) are plain lookups. */
function plainBraceParam(cmd: string, i: number): boolean {
    const close = cmd.indexOf("}", i + 2);
    if (close < 0) return false;
    return /^(#?[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[#?@*!$-])$/.test(cmd.slice(i + 2, close));
}

/**
 * Tokenise and split on control operators, respecting quotes and escapes.
 *
 * With a here-document the line has two readings, and the commands are those
 * of both: its data taken as data up to the delimiter, as the shell does, and
 * split as if it were commands. The first is what runs; the second keeps what
 * deny rules and the other protective checks always saw. Neither alone is
 * enough for them: a quote in the data (`cat '`) would pair with a later one
 * and hide the real command after the delimiter from the second, and a
 * delimiter misread would hide data that runs (`bash <<EOF`) from the first.
 * What approves a command (allow rules, the read-only check, the rules a
 * popup offers) reads it as the shell does: shellCommands.
 */
export function analyzeCommand(cmd: string, discovery = false): CommandAnalysis {
    if (discovery) return scan(cmd, true, true);
    const lexed = scan(cmd, false, false);
    // The readings differ only from the first here-document on, which both see.
    if (!lexed.heredoc) return lexed;
    const shell = scan(cmd, false, true);
    // A delimiter whose end can't be known (`<<$(x)`, `<<$'EOF'`): where its data ends, neither reading
    // can say, and a quote in the data can still pair with a later one in both. So each line is also
    // read on its own, quotes ending with it: what runs after the data is a command in one of the three.
    const lines: SimpleCommand[] = [];
    const lineRedirects: string[] = [];
    if (shell.heredocUncertain) {
        let at = 0;
        for (const line of cmd.split("\n")) {
            const a = scan(line, false, false);
            for (const c of a.commands) lines.push({ ...c, spans: c.spans.map(([from, to]): [number, number] => [from + at, to + at]) });
            lineRedirects.push(...a.redirects);
            at += line.length + 1;
        }
    }
    const key = (c: SimpleCommand) => JSON.stringify([c.spans, c.argv]);
    const seen = new Set<string>();
    const commands = [...shell.commands, ...lexed.commands, ...lines].filter((c) => !seen.has(key(c)) && seen.add(key(c))).sort((x, y) => (x.spans[0]?.[0] ?? 0) - (y.spans[0]?.[0] ?? 0));
    return {
        commands,
        hasSubstitution: lexed.hasSubstitution || shell.hasSubstitution,
        writesFiles: lexed.writesFiles || shell.writesFiles,
        unparsable: lexed.unparsable || shell.unparsable,
        unsafeExpansion: lexed.unsafeExpansion || shell.unsafeExpansion,
        redirects: [...new Set([...lexed.redirects, ...shell.redirects, ...lineRedirects])],
        ...(shell.trailing !== undefined ? { trailing: shell.trailing } : {}),
        heredoc: true,
        ...(shell.heredocOpen ? { heredocOpen: true as const } : {}),
        ...(lexed.bareRedirect || shell.bareRedirect ? { bareRedirect: true as const } : {}),
    };
}

/**
 * The command as the shell reads it: a here-document's lines are data up to
 * its delimiter, not commands. A delimiter it can't read for certain (empty,
 * or with `$` or a backtick) makes it unparsable, so nothing approves it.
 * Only for what approves a command; checks that refuse or flag one use
 * analyzeCommand, which sees both readings.
 */
export function shellCommands(cmd: string): CommandAnalysis {
    const lexed = scan(cmd, false, false);
    return lexed.heredoc ? scan(cmd, false, true) : lexed;
}

type Scanned = CommandAnalysis & { heredocUncertain?: true };

/** A here-document waiting for its lines: they start after the line it's on. */
interface PendingHeredoc {
    delimiter: string;
    tabs: boolean;
    quoted: boolean;
    scripts: string[];
}

/** A word as the shell takes it, from where it starts: quoted pieces, escapes and plain characters. */
const RAW_WORD = /^(?:"[^"\\]*(?:\\[\s\S][^"\\]*)*"|'[^']*'|\\[\s\S]|[^ \t\n;|&<>"'\\])+/;
/** The same, with a backtick substitution as part of it. */
const RAW_WORD_BACKTICKS = /^(?:"[^"\\]*(?:\\[\s\S][^"\\]*)*"|'[^']*'|`[^`\n]*`|\\[\s\S]|[^ \t\n;|&<>"'`\\])+/;
/** A brace expansion. Only space, tab and newline separate words: to the shell `\r`, `\v` and Unicode spaces are letters. */
const BRACE_EXPANSION = /^\{[^ \t\n;|&{}]*(,|\.\.)[^ \t\n;|&{}]*\}/;

const scan = (cmd: string, discovery: boolean, consume: boolean): Scanned => new Scanner(cmd, discovery, consume).run();

/**
 * One pass over a command line, a character at a time. The steps of `run` are tried in order for each: the one that
 * takes the character says so (true), having moved `i` to the last one it took.
 *
 * `consume`: take each here-document's lines as data up to its delimiter.
 * `discovery` (which consumes too) also keeps that data as the stdin of the
 * command it's for, and takes here-strings' and input redirections' words
 * out of the command's arguments.
 */
class Scanner {
    private i = 0;
    private quote: "'" | '"' | null = null;

    // ---- what's found
    private readonly commands: SimpleCommand[] = [];
    private readonly redirects: string[] = [];
    private readonly heredocBodies: [number, number][] = [];
    private hasSubstitution = false;
    private writesFiles = false;
    private unsafeExpansion = false;
    private heredoc = false;
    private heredocOpen = false;
    private heredocUnclear = false;
    /** A command that's only redirections (`2>/dev/null 1>&9`): it has a status of its own, though no words. */
    private bareRedirect = false;
    /** The operator after the last command pushed (`a &&` then a blank line: still &&). */
    private lastOp: string | undefined;

    // ---- the command so far
    private argv: string[] = [];
    private spans: [number, number][] = [];
    private text = "";
    private redirectMayFail = false;
    private globStart: number[] = [];
    private expands: number[] = [];
    private globbed: number[] = [];
    private stdinScripts: string[] = [];
    private readonly fdScripts = new Map<number, string[]>();

    // ---- the word so far
    private word = "";
    private wordStarted = false;
    /** The raw text of the word so far: [start, end). */
    private wordStart = -1;
    private wordEnd = -1;
    /** Some of the word was quoted or escaped (so `''2>x`'s 2 is an argument, not an fd). */
    private wordQuoted = false;
    /** What the word starts with so far: nothing yet, a known character, or a glob or expansion. */
    private wordLead: "none" | "known" | "unknown" = "none";
    private wordExpands = false;
    private wordGlobbed = false;

    private readonly pending: PendingHeredoc[] = [];
    /** Where the last `<` that's an operator was: one escaped or quoted (`\\<<<EOF`) isn't part of a `<<<`. */
    private lessOp = -2;

    constructor(
        private readonly cmd: string,
        private readonly discovery: boolean,
        private readonly consume: boolean,
    ) {}

    run(): Scanned {
        for (; this.i < this.cmd.length; this.i++) {
            const c = this.cmd[this.i]!;
            const n = this.cmd[this.i + 1];
            if (this.quote === "'") this.singleQuoted(c);
            else if (this.quote === '"') this.doubleQuoted(c, n);
            else if (this.quoting(c, n)) continue;
            else {
                this.flagExpansions(c, n);
                if (this.comment(c) || this.separator(c, n) || this.redirection(c, n)) continue;
                this.plain(c);
            }
        }
        const unparsable = this.quote !== null || this.heredocUnclear;
        this.endCommand();
        // A here-document on the last line, with no line after it for data: its delimiter never comes.
        if (this.consume && this.pending.length) this.heredocOpen = true;
        return {
            commands: this.commands,
            hasSubstitution: this.hasSubstitution,
            writesFiles: this.writesFiles,
            unparsable,
            unsafeExpansion: this.unsafeExpansion,
            redirects: this.redirects,
            ...(this.lastOp !== undefined ? { trailing: this.lastOp } : {}),
            ...(this.heredoc ? { heredoc: true as const } : {}),
            ...(this.heredocOpen ? { heredocOpen: true as const } : {}),
            ...(this.heredocUnclear ? { heredocUncertain: true as const } : {}),
            ...(this.heredocBodies.length ? { heredocBodies: this.heredocBodies } : {}),
            ...(this.bareRedirect ? { bareRedirect: true as const } : {}),
        };
    }

    // ---- words

    private mark(from: number, to: number) {
        if (this.wordStart < 0) this.wordStart = from;
        this.wordEnd = to;
    }

    private lead(unknown: boolean) {
        if (this.wordLead === "none") this.wordLead = unknown ? "unknown" : "known";
    }

    /** Takes [i, end) as it's written, with nothing of it an argument. */
    private takeRaw(end: number) {
        this.text += this.cmd.slice(this.i, end);
        this.i = end - 1;
    }

    private endWord() {
        if (this.wordStarted) {
            // A lone `[` matches nothing (it's the test command): no glob.
            if (this.word === "[" && !this.wordQuoted) this.wordGlobbed = false;
            if (this.wordGlobbed && this.wordLead === "unknown") this.globStart.push(this.argv.length);
            if (this.wordExpands) this.expands.push(this.argv.length);
            if (this.wordGlobbed) this.globbed.push(this.argv.length);
            this.argv.push(this.word);
            this.spans.push([this.wordStart, this.wordEnd]);
        }
        this.word = "";
        this.wordStarted = false;
        this.wordQuoted = false;
        this.wordLead = "none";
        this.wordExpands = false;
        this.wordGlobbed = false;
        this.wordStart = this.wordEnd = -1;
    }

    private endCommand(op?: string) {
        this.endWord();
        if (this.argv.length) {
            this.commands.push({
                text: this.text.trim(),
                argv: this.argv,
                spans: this.spans,
                ...(this.discovery ? { stdinScripts: this.stdinScripts } : {}),
                ...(this.lastOp !== undefined ? { after: this.lastOp } : {}),
                ...(this.redirectMayFail ? { redirectMayFail: true as const } : {}),
                ...(this.globStart.length ? { globStart: this.globStart } : {}),
                ...(this.expands.length ? { expands: this.expands } : {}),
                ...(this.globbed.length ? { globbed: this.globbed } : {}),
            });
            this.lastOp = op;
        } else if (/[<>]/.test(this.text)) this.bareRedirect = true;
        this.globStart = [];
        this.expands = [];
        this.globbed = [];
        this.argv = [];
        this.stdinScripts = [];
        this.fdScripts.clear();
        this.spans = [];
        this.text = "";
        this.redirectMayFail = false;
    }

    // ---- quotes and escapes

    private singleQuoted(c: string) {
        if (c === "'") this.quote = null;
        else {
            this.lead(false);
            this.word += c;
        }
        this.mark(this.i, this.i + 1);
        this.text += c;
    }

    private doubleQuoted(c: string, n: string | undefined) {
        const { i } = this;
        this.mark(i, i + 1);
        if (c === "\\" && n !== undefined) {
            // In double quotes a backslash only escapes $ ` " \ and a newline; before anything else it stays (`"\u0025d"`).
            if (n !== "\n") {
                this.lead(false);
                this.word += '$`"\\'.includes(n) ? n : c + n;
            }
            this.text += c + n;
            this.mark(i, i + 2);
            this.i++;
            return;
        }
        if (c === '"') this.quote = null;
        else {
            const nj = this.nextJoined();
            if (c === "`" || (c === "$" && nj === "(")) this.hasSubstitution = true;
            if (this.unsafeDollar(c, n, nj)) this.unsafeExpansion = true;
            const expansion = this.expansionAt(i);
            if (expansion) this.wordExpands = true;
            this.lead(expansion);
            this.word += c;
        }
        this.text += c;
    }

    /** An escape, or where a quoted piece starts. */
    private quoting(c: string, n: string | undefined): boolean {
        const { i, cmd } = this;
        if (c === "\\" && n !== undefined) {
            if (n === "\n") {
                this.i++;
                return true;
            }
            this.lead(false);
            this.word += n;
            this.wordStarted = true;
            this.wordQuoted = true;
            this.mark(i, i + 2);
            this.text += c + n;
            this.i++;
            return true;
        }
        // $'\x2do' and (bash) $"-o" decode to text a plain reading misses
        // (`sort $'-o' out`): argv gets the decoded word so deny rules see it,
        // and the command is never read-only.
        if (c === "$" && n === "'") {
            const [decoded, end] = ansiC(cmd, i + 2);
            if (decoded) this.lead(false);
            this.word += decoded;
            this.wordStarted = true;
            this.wordQuoted = true;
            this.unsafeExpansion = true;
            this.mark(i, Math.min(end + 1, cmd.length));
            this.text += cmd.slice(i, end + 1);
            if (end >= cmd.length) this.quote = "'";
            this.i = end;
            return true;
        }
        if (c === "$" && n === '"') {
            this.unsafeExpansion = true;
            this.mark(i, i + 1);
            this.text += c;
            return true;
        }
        if (c !== "'" && c !== '"') return false;
        this.quote = c;
        this.wordStarted = true;
        this.wordQuoted = true;
        this.mark(i, i + 1);
        this.text += c;
        return true;
    }

    // ---- expansions

    /**
     * The next character once escaped newlines are joined, as the shell joins them before it reads
     * `$(`, `${`, `$[` or `<(` (`$\⏎(touch x)` is `$(touch x)`). Only the checks that flag a line use it.
     */
    private nextJoined(): string | undefined {
        const { cmd, i } = this;
        let next = cmd[i + 1];
        for (let k = i + 1; cmd[k] === "\\" && cmd[k + 1] === "\n"; k += 2) next = cmd[k + 2];
        return next;
    }

    /** `$` at `at` starts an expansion (`$x`, `${x}`, `$1`, `$?`), not a literal dollar (`a$`, `$ `). */
    private expansionAt(at: number): boolean {
        return this.cmd[at] === "$" && /[A-Za-z_{0-9?#@*!$=~^+-]/.test(this.cmd[at + 1] ?? "");
    }

    /** `$[…]`, or `${…}` with more in it than a name. */
    private unsafeDollar(c: string, n: string | undefined, nj: string | undefined): boolean {
        return c === "$" && (nj === "[" || (nj === "{" && (nj !== n || !plainBraceParam(this.cmd, this.i))));
    }

    /** Notes what an unquoted character may run or become. It's still taken by the steps after this one. */
    private flagExpansions(c: string, n: string | undefined) {
        const nj = this.nextJoined();
        if (c === "`" || (c === "$" && nj === "(") || ((c === "<" || c === ">") && nj === "(")) this.hasSubstitution = true;
        if (this.unsafeDollar(c, n, nj)) this.unsafeExpansion = true;
        // `$\⏎'…'` is still ANSI-C quoting, `$\⏎"…"` still a locale string.
        if (c === "$" && nj !== n && (nj === "'" || nj === '"')) this.unsafeExpansion = true;
        if (c === "(" || c === ")") this.unsafeExpansion = true;
        if (c === "{" && BRACE_EXPANSION.test(this.cmd.slice(this.i))) this.unsafeExpansion = true;
    }

    // ---- between words and commands

    private comment(c: string): boolean {
        const { cmd } = this;
        if (c !== "#" || this.wordStarted || (this.i > 0 && !/[ \t\n]/.test(cmd[this.i - 1]!))) return false;
        // comment to end of line
        while (this.i < cmd.length && cmd[this.i] !== "\n") this.i++;
        this.endCommand(this.i < cmd.length ? "\n" : undefined);
        if (this.consume && this.pending.length) this.i = this.consumeHeredocs(this.i + 1);
        return true;
    }

    private separator(c: string, n: string | undefined): boolean {
        if (c !== ";" && c !== "\n" && c !== "|" && c !== "&") return false;
        const { cmd, i } = this;
        // `2>&1` / `>&2`: & directly after a redirection is not a separator.
        if (c === "&" && (cmd[i - 1] === ">" || cmd[i - 1] === "<")) {
            this.word += c;
            this.mark(i, i + 1);
            this.text += c;
            return true;
        }
        const doubled = c !== "\n" && n === c;
        if (doubled) this.i++;
        let op = doubled ? c + c : c;
        if (c === ";" && cmd[this.i + 1] === "&") {
            op += "&";
            this.i++;
        }
        this.endCommand(op);
        if (this.consume && c === "\n" && this.pending.length) this.i = this.consumeHeredocs(this.i + 1);
        return true;
    }

    private plain(c: string) {
        if (c === " " || c === "\t") {
            this.endWord();
            this.text += c;
            return;
        }
        const glob = c === "*" || c === "?" || c === "[";
        const expansion = this.expansionAt(this.i);
        if (glob) this.wordGlobbed = true;
        if (expansion) this.wordExpands = true;
        this.lead(glob || expansion);
        this.word += c;
        this.wordStarted = true;
        this.mark(this.i, this.i + 1);
        this.text += c;
    }

    // ---- redirections

    private redirection(c: string, n: string | undefined): boolean {
        if (c !== ">" && c !== "<") return false;
        const { cmd, i } = this;
        // The 2nd and 3rd `<` of a here-string (`<<<EOF`) follow an operator `<`.
        const inHereString = c === "<" && this.lessOp === i - 1;
        if (c === "<") this.lessOp = i;
        const fd = this.endRedirectedWord(c);
        if (c === "<") {
            this.redirectMayFail = true;
            if (n === "<" && !inHereString && cmd[i + 2] !== "<") this.heredoc = true;
        }
        if (this.discovery && (this.trackInput(c, n, fd) || (c === "<" && n === "<" && this.takeInlineInput(fd)))) return true;
        // `<<EOF`, `<<-EOF`: its lines up to the delimiter are data. Also where `<<` may not be one
        // (`$((1<<2))`, a subshell): what that line flags already keeps it from being approved, and
        // analyzeCommand still has its lines as commands for the checks that refuse. Never inside a
        // here-string: `<<<EOF` is the word EOF, and its 2nd and 3rd `<` aren't a here-document.
        if (this.consume && !this.discovery && c === "<" && n === "<" && cmd[i + 2] !== "<" && !inHereString && this.takeHeredoc()) return true;
        this.takeRaw((c === ">" ? this.outputTarget() : i) + 1);
        return true;
    }

    /** Ends the word before a redirection: the descriptor it's for, when that word is one. */
    private endRedirectedWord(c: string): number {
        const number = /^\d+$/.test(this.word) && !this.wordQuoted;
        // Only the last redirection of stdin supplies the interpreter's input.
        // Other descriptors and superseded heredocs still have data to skip.
        const fd = number ? Number(this.word) : c === "<" ? 0 : 1;
        // `2>`, `2>>`, `0<`: an unquoted digit right before the operator is the fd, not an argument.
        // Only one digit: zsh passes `10>x`'s 10 to the command (bash takes it as fd 10).
        if (number && this.word.length === 1) {
            // A redirection of a descriptor other than stdout and stderr: 0 and 3+ may be closed.
            if (c === ">" && this.word !== "1" && this.word !== "2") this.redirectMayFail = true;
            this.word = "";
            this.wordStarted = false;
        } else if (number) this.redirectMayFail = true; // bash takes `10>x` as fd 10
        this.endWord();
        return fd;
    }

    /** Follows which here-document each descriptor reads. True when it took a redirection's operand, which is no argument. */
    private trackInput(c: string, n: string | undefined, fd: number): boolean {
        const { cmd } = this;
        let j = this.i + 1;
        if (n === ">" || n === "|" || n === "&") j++;
        while (cmd[j] === " " || cmd[j] === "\t") j++;
        const raw = cmd.slice(j).match(RAW_WORD)?.[0] ?? "";
        const target = n === "&" ? analyzeCommand(raw) : undefined;
        const unknown = target && (target.hasSubstitution || target.unsafeExpansion || target.commands[0]?.expands?.length);
        const operand = target?.commands[0]?.argv[0];
        const copy = !unknown && operand ? /^(\d+)(-?)$/.exec(operand) : null;
        // Descriptor copies retain the same pending heredoc, including
        // self-copies and input saved on another fd and restored later.
        // An expanded descriptor may be a self-copy; don't discard its
        // existing script when we cannot settle the source descriptor.
        const scripts = copy ? (this.fdScripts.get(Number(copy[1])) ?? []) : unknown ? (this.fdScripts.get(fd) ?? []) : [];
        this.fdScripts.set(fd, scripts);
        if (copy?.[2]) this.fdScripts.delete(Number(copy[1]));
        this.stdinScripts = this.fdScripts.get(0) ?? [];
        if (!((c === "<" && n !== "<") || (n === "&" && (copy || unknown || operand === "-")))) return false;
        // Input operands are redirection targets, not shell script
        // arguments. Consume them before considering a later heredoc.
        this.takeRaw(j + raw.length);
        return true;
    }

    /** `<<EOF` or `<<<text` in discovery: what it gives descriptor `fd` is kept as the command's stdin. */
    private takeInlineInput(fd: number): boolean {
        const { cmd, i } = this;
        const hereString = cmd[i + 2] === "<";
        const tabs = !hereString && cmd[i + 2] === "-";
        const j = this.afterBlanks(i + (hereString || tabs ? 3 : 2));
        const raw = cmd.slice(j).match(RAW_WORD)?.[0] ?? "";
        const value = analyzeCommand(raw).commands[0]?.argv[0] ?? "";
        const scripts = this.fdScripts.get(fd)!;
        if (hereString) scripts.push(value + "\n");
        else this.pending.push({ delimiter: value, tabs, quoted: quotedDelimiter(raw), scripts });
        this.takeRaw(j + raw.length);
        return true;
    }

    /** `<<EOF`: true when its delimiter can be read, so its lines can be told from commands. */
    private takeHeredoc(): boolean {
        const { cmd, i } = this;
        const tabs = cmd[i + 2] === "-";
        const j = this.afterBlanks(i + (tabs ? 3 : 2));
        const raw = cmd.slice(j).match(RAW_WORD_BACKTICKS)?.[0] ?? "";
        const delim = raw ? scan(raw, false, false) : undefined;
        const value = delim?.commands[0]?.argv[0];
        // A delimiter that's certain: a word, as written, with no expansion or parenthesis in it.
        const certain = delim && value !== undefined && /^\S+$/.test(value) && !delim.unparsable && delim.commands.length === 1 && delim.commands[0]!.argv.length === 1 && !/[$`()]/.test(raw);
        // bash, zsh and sh take one with `$` or backticks as it's written (`<<$X` ends at a line `$X`):
        // read so, though never approved. Parentheses and spaces in it can't be read at all, nor
        // `$'…'` and `$"…"`, which some shells decode (`<<$'EOF'` ends at EOF in bash) and others don't.
        // For those, analyzeCommand also reads the line a line at a time (see there).
        const literal = certain || !raw || /[()]/.test(raw) || /\$['"]/.test(raw) || /\s/.test(raw.replace(/`[^`\n]*`/g, "")) ? undefined : raw.replace(/\\(.)/gs, "$1").replace(/['"]/g, "");
        if (!certain) this.heredocUnclear = true;
        const delimiter = certain ? value : literal;
        if (delimiter === undefined) return false;
        this.pending.push({ delimiter, tabs, quoted: quotedDelimiter(raw), scripts: [] });
        this.takeRaw(j + raw.length);
        return true;
    }

    /** Past blanks and escaped newlines. */
    private afterBlanks(j: number): number {
        const { cmd } = this;
        while (cmd[j] === " " || cmd[j] === "\t" || (cmd[j] === "\\" && cmd[j + 1] === "\n")) j += cmd[j] === "\\" ? 2 : 1;
        return j;
    }

    /** Notes where a `>` writes. The last character of the redirection, when nothing after the operator is an argument (`>&2`, `>/dev/null`). */
    private outputTarget(): number {
        const { cmd, i } = this;
        let j = i + 1;
        if (cmd[j] === ">" || cmd[j] === "|") j++;
        const fd = cmd[j] === "&" ? /^(\d+|-)(?=$|[ \t\n;|&)<>])/.exec(cmd.slice(j + 1)) : null;
        if (fd) {
            // >&2 / >&- style: fd duplication or close, harmless (onto stdout or stderr, which are open, it can't fail)
            if (fd[1] !== "1" && fd[1] !== "2") this.redirectMayFail = true;
            return j + fd[0].length;
        }
        if (cmd[j] === "&") j++; // `>&file` sends stdout and stderr to a file
        while (cmd[j] === " " || cmd[j] === "\t") j++;
        // The whole word, however its pieces are quoted: `"src"/../../out` is one target.
        const raw = cmd.slice(j).match(/^(?:"[^"]*"|'[^']*'|[^ \t\n;|&<>"'])+/)?.[0] ?? "";
        // Quotes removed as the shell does: `'"x"'` is the name "x" with its double quotes.
        const target = (raw.match(/"[^"]*"|'[^']*'|\\.?|[^"'\\]+/g) ?? []).map((p) => (p[0] === "'" || p[0] === '"' ? p.slice(1, -1) : p[0] === "\\" ? p.slice(1) : p)).join("");
        if (/^\/dev\/(null|stdout|stderr)$/.test(target)) {
            // Opening /dev/stdout or /dev/stderr fails when that descriptor is closed.
            if (target !== "/dev/null") this.redirectMayFail = true;
            return j + raw.length - 1;
        }
        this.writesFiles = true;
        this.redirectMayFail = true;
        this.redirects.push(target);
        return i;
    }

    // ---- here-documents

    /** Takes the lines of the here-documents waiting, from `start`: the last character of the last one. */
    private consumeHeredocs(start: number): number {
        let pos = start;
        for (const doc of this.pending) pos = this.consumeHeredoc(doc, pos);
        this.pending.length = 0;
        return pos - 1;
    }

    private consumeHeredoc(doc: PendingHeredoc, from: number): number {
        const { cmd } = this;
        let pos = from;
        let data = "";
        let ended = false;
        let dataEnd = pos;
        while (pos < cmd.length) {
            dataEnd = pos;
            let value = "";
            let newline = false;
            // Unquoted heredocs join escaped newlines before checking their
            // delimiter. Quoted documents retain those bytes literally.
            while (pos < cmd.length) {
                const end = cmd.indexOf("\n", pos);
                const line = cmd.slice(pos, end < 0 ? cmd.length : end);
                pos = end < 0 ? cmd.length : end + 1;
                newline = end >= 0;
                const slashes = line.match(/\\+$/)?.[0].length ?? 0;
                if (!doc.quoted && newline && slashes % 2) {
                    value += line.slice(0, -1);
                    continue;
                }
                value += line;
                break;
            }
            if (doc.tabs) value = value.replace(/^\t+/, "");
            if (value === doc.delimiter) {
                ended = true;
                break;
            }
            data += value + (newline ? "\n" : "");
        }
        if (!ended) {
            this.heredocOpen = true;
            dataEnd = pos;
        }
        this.heredocBodies.push([from, dataEnd]);
        // The shell expands an unquoted document's data: `$(…)` and backticks in it run.
        // It joins escaped newlines first (`$\⏎(…)` is `$(…)`), so both the lines as written and joined are read.
        if (!doc.quoted) for (const body of [cmd.slice(from, dataEnd), data]) this.flagData(body);
        doc.scripts.push(data);
        return pos;
    }

    /** Notes what a here-document's data runs as the shell expands it. */
    private flagData(body: string) {
        if (/`|\$\(/.test(body)) this.hasSubstitution = true;
        for (let k = body.indexOf("$"); k >= 0; k = body.indexOf("$", k + 1)) {
            if (body[k + 1] === "[" || (body[k + 1] === "{" && !plainBraceParam(body, k))) this.unsafeExpansion = true;
        }
    }
}

/** A here-document whose delimiter has any quoting in it is taken as it's written, with nothing in it expanded. */
const quotedDelimiter = (raw: string) => /['"\\]/.test(raw.replace(/\\\n/g, ""));
