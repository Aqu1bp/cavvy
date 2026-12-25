// How this session gets its name, from a prompt or the conversation so far.
import type { Session } from "../agent/session";
import { WholeTurnsOnly } from "../backends/one-off";
import type { Message, ModelInfo, ProviderClient } from "../providers/types";
import { redact, redactPrefix } from "../util/redact";
import { RpcError } from "../util/rpc-error";
import type { SessionState } from "./protocol";
import { type TitleQueue, numberedTitles, titlesByNumber } from "./title-queue";

/** A session title as it's stored: one line, 120 characters at most ("" if there's nothing left). */
export function cleanTitle(title: string): string {
    return title.replace(/\s+/g, " ").trim().slice(0, 120);
}

/** What a session's title is asked to be. */
const TITLE_RULES = 'saying what\'s asked for in 2 to 6 words, as in "Fix login redirect on Safari". Sentence case, no quotes, no Markdown, no trailing punctuation.';

/** A model's answer as a title: its first line, without a label, marks or the quotes around it; undefined when it's a paragraph. */
export function modelTitle(raw: string | undefined): string | undefined {
    const title = raw
        ?.replace(/<[^>]*>/g, "")
        .split("\n")
        .map((l) => l.trim())
        .find(Boolean)
        ?.replace(/`/g, "")
        .replace(/^[*#\s]+/, "")
        .replace(/^(session\s+)?(title|name):[*\s]*/i, "")
        .replace(/[*.\s]+$/, "")
        // Only a pair around all of it: a word quoted at its end keeps both.
        .replace(/^(["'])((?:(?!\1).)*)\1$|^“([^“”]*)”$/, "$2$3")
        .replace(/[*.\s]+$/, "");
    return title && title.split(/\s+/).length <= 12 ? cutTitle(title) : undefined;
}

/** `t` in 60 characters, cut at a word. */
function cutTitle(t: string): string {
    if (t.length <= 60) return t;
    const cut = t.slice(0, 60);
    const space = cut.lastIndexOf(" ");
    return `${(space > 30 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

/**
 * The conversation as a title is made from: its first request, then the latest of what was said (newest last), each
 * line marked with who said it. Text only: no tool calls or results, no system reminders. Empty with nothing said.
 */
export function conversationGist(messages: readonly Message[], max = 4000): string {
    const said = messages
        .map((m) => ({ who: m.role === "user" ? "User" : "Assistant", text: m.content.map((p) => (p.type === "text" ? p.text : "")).join("\n").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/\s+/g, " ").trim() }))
        .filter((m) => m.text);
    if (!said.length) return "";
    const line = (m: (typeof said)[number], n: number) => `${m.who}: ${m.text.length > n ? `${m.text.slice(0, n)}…` : m.text}`;
    const first = said[0]!.who === "User" ? line(said[0]!, 800) : "";
    const latest: string[] = [];
    let room = max - first.length;
    for (let i = said.length - 1; i >= (first ? 1 : 0) && room > 100; i--) {
        const l = line(said[i]!, Math.min(600, room - 20));
        latest.unshift(l);
        room -= l.length + 1;
    }
    return [first && `First request:\n${first}`, latest.length ? `Latest:\n${latest.join("\n")}` : ""].filter(Boolean).join("\n\n");
}

/** A first message that's only a greeting, a thanks, a yes or a test: nothing to name a session after. */
const SMALL_TALK = /^(h(i+|ello|ey+|iya|owdy)|yo|sup|hola|greetings|good (morning|afternoon|evening|day)|thanks?( you)?( so much| a lot)?|thx|ty|ok(ay)?|k|cool|nice|great|yes|no|yep|nope|sure|test(ing)?|ping|hm+|\?+)(\s+(there|all|everyone|again|claude|cavvy|buddy|friend|mate))?[\s!.?,:)(]*$/i;

/**
 * A prompt with the GUI's review comments (<review_comment> blocks, see src/words/review-comments.ts)
 * said in words: each comment's text, without its markup and the lines it quotes. For titles.
 */
export function reviewGist(prompt: string): string {
    return prompt.includes("<review_comment ") ? prompt.replace(/<review_comment [^>]*>\n([\s\S]*?)\n\n`{3,}diff\n[\s\S]*?<\/review_comment>/g, "$1") : prompt;
}

/** Whether a prompt says enough to name the session after (a later one is tried if not). */
export function titleWorthy(prompt: string): boolean {
    const t = prompt.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
    return t.replace(/[^\p{L}\p{N}]/gu, "").length >= 3 && !SMALL_TALK.test(t);
}

/** Title requests per session, failures included: a model that can't give one isn't asked forever. */
const TITLE_TRIES = 3;

/**
 * A title made from the prompt itself, for when no model gives one: its
 * first line that says something, cut at a word to 60 characters.
 */
export function promptTitle(prompt: string): string | undefined {
    const line = prompt
        .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
        .split("\n")
        // A link reads as where it goes: no scheme or www (and no "Https" once capitalized below); a quoted tag, as its name.
        .map((l) => l.replace(/^[\s#>*-]+/, "").replace(/\bhttps?:\/\/(www\.)?/gi, "").replace(/(^|\s)@"([^"]+)"/g, "$1$2").replace(/\s+/g, " ").trim())
        .find((l) => /[\p{L}\p{N}]/u.test(l));
    if (!line) return undefined;
    const t = line.length > 60 ? cutTitle(line) : line.replace(/[\s./]+$/, "");
    // A plain first word starts it in capitals, as a model's title would; not a path or a name like `src/x`.
    return /^\p{Ll}[\p{L}']*(?=[\s,:;!?]|$)/u.test(t) ? t[0]!.toUpperCase() + t.slice(1) : t;
}

interface SessionTitlesHost {
    session: Pick<Session, "meta" | "title" | "messages" | "accountId" | "setTitle">;
    hasClient(): boolean;
    title: TitleQueue["title"];
    log(message: string): void;
    setState(patch: Pick<SessionState, "title">): void;
    suggestionsKept(): void;
    sessionChanged(): void;
    ready(): Promise<void>;
    closed(): boolean;
    smallTarget(): Promise<{ model: ModelInfo; client: ProviderClient }>;
    complete(system: string, prompt: string, signal: AbortSignal, opts: { target: { model: ModelInfo; client: ProviderClient }; maxTokens?: number }): Promise<string>;
    oneOffRefused(e: unknown, target: { model: ModelInfo }, what: string): RpcError | undefined;
    failed(message: string, error: unknown): void;
}

export class SessionTitles {
    constructor(private readonly host: SessionTitlesHost) {}

    /** A title request is running or got one; cleared when it failed, so a later prompt tries again. */
    private titleAsked = false;
    private titleTries = 0;
    /** The first prompt a title was asked about: the one to name the session after when no model will. */
    private titleFrom?: string;
    /** The title being asked for: closing the session stops it (on a CLI, its process). */
    private titleAbort?: AbortController;

    consider(about: string) {
        if (!this.host.session.title && !this.titleAsked && this.titleTries < TITLE_TRIES && titleWorthy(about)) void this.generate(about);
    }

    dispose() {
        this.titleAbort?.abort();
    }

    rename(title: string) {
        // Shown and listed as it is: a key in the prompt it was made from stays out (on disk it's redacted anyway).
        const t = cleanTitle(redact(title));
        // A title still being made when it was closed.
        if (!t || this.host.closed()) return;
        this.host.session.setTitle(t);
        this.host.setState({ title: t });
        // Where its suggestions' cards are, as the other sessions in its repository are told.
        this.host.suggestionsKept();
        this.host.sessionChanged();
    }

    async generate(prompt: string) {
        if (!this.host.hasClient()) return;
        this.titleAsked = true;
        this.titleTries++;
        // Redacted before it's cut or capitalized: then a key in it no longer looks like one.
        this.titleFrom ??= redact(prompt);
        let title: string | undefined;
        const RULES = TITLE_RULES;
        // Claude Code and Codex answer it as a one-off (backends/one-off.ts), on their light model: a CLI process of its
        // own each time. Sessions asking while one runs are asked about together after it (title-queue.ts).
        try {
            const target = await this.host.smallTarget();
            const key = `${target.model.provider}\0${target.model.id}\0${this.host.session.accountId(target.model.provider) ?? ""}`;
            const mine = (this.titleAbort = new AbortController()).signal;
            const raw = await this.host.title(key, prompt, async (prompts) => {
                // A CLI starts a process of its own for it: a few seconds more than an API call. Asked for others too, it
                // isn't stopped with this session.
                const signal = prompts.length > 1 ? AbortSignal.timeout(60_000) : AbortSignal.any([AbortSignal.timeout(45_000), mine]);
                if (prompts.length === 1) {
                    // Cut after redacting, so a registered value crossing the cut can't leave a prefix.
                    // Given as something to name: on its own, a light model answers a short request ("ok", a poem's first line).
                    return [await this.host.complete(`You name coding-assistant sessions for a sidebar. You're given the first request of a session, in <request> tags. Reply with only the session's title, ${RULES}`, `<request>\n${redactPrefix(prompts[0]!, 3000)}\n</request>\n\nTitle:`, signal, { target })];
                }
                const reply = await this.host.complete(
                    `You name coding-assistant sessions for a sidebar. Each session's first request is below, numbered. Reply with one line per session, in order, each its number, a period and its title, ${RULES}`,
                    numberedTitles(prompts.map((p) => redactPrefix(p, 1000))),
                    signal,
                    { target, maxTokens: 64 * prompts.length + 256 },
                );
                return titlesByNumber(reply, prompts.length);
            });
            mine.throwIfAborted();
            title = modelTitle(raw);
            // Not a title: the prompt said back, or a paragraph.
            if (raw && !title) this.host.log(`session ${this.host.session.meta.id}: the title it got was the prompt said back, or a paragraph`);
        } catch (e) {
            // Its model can't answer one at all (Antigravity, an ACP agent): the prompt names it now.
            if (e instanceof WholeTurnsOnly) this.titleTries = TITLE_TRIES;
            else this.host.failed(`session ${this.host.session.meta.id}: no title (try ${this.titleTries} of ${TITLE_TRIES}): ${(e as Error).message}`, e);
        }
        // The last try failed too: the first prompt that said something names it.
        if (!title && this.titleTries >= TITLE_TRIES) title = promptTitle(this.titleFrom);
        if (title && !this.host.session.title) this.rename(title);
        // Until one comes, the sidebar shows the first prompt; a later prompt asks again.
        else if (!title) this.titleAsked = false;
    }

    /**
     * Named again from the conversation so far (the row's or the title bar's Regenerate title), by the model and rules
     * the first title was made with. The new title, or an error: the old title stays.
     */
    async regenerate(): Promise<string> {
        await this.host.ready();
        if (!this.host.hasClient() || this.host.closed()) throw new RpcError("This session has no model to name it with.", "no_model");
        const about = conversationGist(this.host.session.messages);
        if (!about) throw new RpcError("Nothing to name it after yet.", "empty");
        let raw: string;
        let target: { model: ModelInfo; client: ProviderClient } | undefined;
        try {
            target = await this.host.smallTarget();
            raw = await this.host.complete(`You name coding-assistant sessions for a sidebar, from the conversation so far: what it's about now, not only how it started. Reply with only the title, ${TITLE_RULES}`, redactPrefix(about, 4000), AbortSignal.timeout(60_000), { target });
        } catch (e) {
            const refused = target && this.host.oneOffRefused(e, target, "make a title");
            if (refused) throw new RpcError(refused.message, "unsupported");
            this.host.failed(`session ${this.host.session.meta.id}: no new title: ${(e as Error).message}`, e);
            // The provider's own words (a timeout's "aborted") are in the log, as git drafts have it.
            throw new RpcError("Couldn't make a title.", "failed");
        }
        const title = modelTitle(raw);
        if (!title) {
            // The prompt said back, or a paragraph: to the user, as any other failure.
            this.host.log(`session ${this.host.session.meta.id}: no new title: the answer wasn't a title`);
            throw new RpcError("Couldn't make a title.", "failed");
        }
        if (this.host.closed()) throw new RpcError("The session was closed.", "closed");
        this.rename(title);
        return title;
    }
}
