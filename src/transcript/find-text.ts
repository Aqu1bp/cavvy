// What Find in a conversation finds: the text each part of a turn shows, as the page shows it, and where a query
// appears in it. No page needed: the window counts the turns it has, the server those it hasn't sent
// (src/server/find.ts), and both count the same way.

import { foldCase, type Block, type SessionFindMatch, type Turn } from "../server/protocol";
import { answerReads, answersOf, cardOf } from "./cards";
import { planTitle } from "../server/plan-title";
import { commandDescription, sameInARow, toolLabel } from "./tool-words";
import { commandLabel, commandMeta, firstStep, liveCommand, outputLines } from "./command-row";
import { stripAnsi } from "../util/ansi";
import { renderMarkdown } from "./markdown";
import { splitComments } from "./review-comments";
import { hasCompactSummary, noticeReads, quietWake } from "./notices";

/** More than this and the count says "N+". */
export const MAX_MATCHES = 5000;

// A page can leave the window between steps. Keep the same position
// for a local match that we receive for a match found by the server.
export type FindMatch = SessionFindMatch;

/** The renderer and its text cache belong to one reader. A browser can use its own parser for character references. */
export function createFindText(decode: (text: string) => string) {
    const shownText = new Map<string, string>();
    /** How much shownText holds (characters, sources and texts): let go of past SHOWN_MOST, as 4,000 long replies were many megabytes kept for good. */
    let shownChars = 0;
    const SHOWN_MOST = 1_000_000;

    /**
     * The text of HTML the transcript renders, as the page has it (an element's textContent): its tags taken out and its
     * characters decoded. Exactly so for what renderMarkdown makes: its attributes are escaped (no ">" in them), and raw
     * HTML in a reply is shown as text (escaped), so there's nothing else to parse.
     */
    function htmlText(html: string): string {
        const text = html.replace(/<[^>]*>/g, "");
        return text.includes("&") ? decode(text) : text;
    }

    /** Markdown as it reads on the page: rendered the way the transcript renders it, then its text. */
    function plain(md: string): string {
        let text = shownText.get(md);
        if (text === undefined) {
            text = htmlText(renderMarkdown(md));
            // Finished replies don't change; a streaming one is a new key each time, so old ones go.
            if (shownChars > SHOWN_MOST) {
                shownText.clear();
                shownChars = 0;
            }
            shownText.set(md, text);
            shownChars += md.length + text.length;
        }
        return text;
    }

    /**
     * What a block shows, as find sees it. Thinking isn't searched; a tool row is its title and summary, not its
     * output (its details are for reading, not searching); a finished command's row is its command and output too.
     */
    /** `counted`: the first of a run of the same call, drawn as one row with a count and no result (sameInARow). */
    function blockText(b: Block, counted = false): string | undefined {
        switch (b.t) {
            case "text":
                return plain(b.text);
            case "tool": {
                const l = toolLabel(b);
                // A sub-agent's row starts with its task, not the word "Agent", running or not.
                if (b.agent) return typeof b.input?.description === "string" && b.input.description.trim() ? b.input.description.trim() : l.arg;
                // A plan's card: its title (the rest is a faded glimpse; the plan dialog has all of it).
                if (cardOf(b) === "plan") return b.status === "streaming" || b.status === "queued" ? undefined : planTitle(String(b.input?.plan ?? "")) || "Plan";
                if (cardOf(b) === "answer") return answersOf(b)!.map(answerReads).join("\n");
                if (cardOf(b) === "command") {
                    // As its row reads folded: its label (what it's for, or the command shortened) and what it came to;
                    // opened, all of the command and its output.
                    if (b.status === "streaming") return undefined;
                    // Under way, the turn's live line shows it: what it says after its label is what find counts there.
                    if (b.status === "running" || b.status === "queued") return liveCommand(b);
                    if (b.status === "awaiting") return commandDescription(b) ?? firstStep(String(b.input?.command ?? ""));
                    const head = [commandLabel(b), commandMeta(b)].filter(Boolean).join(" ");
                    const command = String(b.input?.command ?? "").trim();
                    // Its output as the opened row draws it (without the exit code the tool adds: the footer, which find skips, says it).
                    const output = outputLines(b.output, b.status === "error").join("\n");
                    return [head, command || undefined, output.trim() ? output : undefined].filter(Boolean).join("\n");
                }
                // Still running: its argument, which its live row shows as long as it runs (nothing while the call is still arriving).
                if (b.status === "running" || b.status === "queued" || b.status === "awaiting") return l.arg;
                if (b.status === "streaming") return undefined;
                // As the row reads, a space between each part (ToolRow puts one there): verb, argument, summary.
                // A card (an edit, a command) doesn't show its verb: it's there for the screen reader only.
                const meta = counted ? undefined : b.status === "denied" ? "Declined" : b.diff && b.status === "ok" ? undefined : b.summary;
                return [cardOf(b) ? undefined : l.verb, l.arg, meta].filter(Boolean).join(" ");
            }
            case "peer":
                // A message from another session that joined the turn, as it's quoted.
                return b.text;
            case "notice":
                // As it reads opened (notices.ts): its title or line, then what folds under it.
                return noticeReads(b, Date.now());
            case "compact":
                return hasCompactSummary(b.summary) ? plain(b.summary) : undefined;
            case "shell":
                return `${b.command}\n${stripAnsi(b.output)}`;
            default:
                return undefined;
        }
    }

    function findParts(turn: Turn): { part: string; text: string }[] {
        const out: { part: string; text: string }[] = [];
        // A wake's text is drawn as a quiet line over what its turn shows (TurnView wokenBy): with nothing, nowhere.
        if (turn.prompt?.text && (!quietWake(turn.prompt) || turn.blocks.length)) {
            // As drawn: the typed text, then each review comment's text (their markup isn't shown).
            const { text, comments } = splitComments(turn.prompt.text);
            out.push({ part: "prompt", text: [text, ...comments.map((c) => c.text)].filter(Boolean).join("\n") });
        }
        // The same call made again in a row is drawn once, counted (Activity.tsx StepRows): no row of its own to find in.
        const same = sameInARow(turn.blocks, { apart: (t) => Boolean(cardOf(t)) });
        for (const b of turn.blocks) {
            if (same.joined.has(b.id)) continue;
            const text = blockText(b, same.more.has(b.id));
            if (text) out.push({ part: b.id, text });
        }
        return out;
    }

    /** Every place `query` (literal, any case) appears, in order. */
    function findMatches(turns: readonly Turn[], query: string): FindMatch[] {
        return matchesIn(turns, foldedParts, query);
    }

    /** A turn's parts with their text case-folded: what's searched (findMatches; the server keeps them: src/server/find.ts). */
    function foldedParts(turn: Turn): { part: string; folded: string }[] {
        return findParts(turn).map((p) => ({ part: p.part, folded: foldCase(p.text) }));
    }

    return { htmlText, plain, findParts, findMatches, foldedParts };
}

/** Every place `query` appears in these turns' parts (`parts`), in order, at most MAX_MATCHES. */
export function matchesIn(turns: readonly Turn[], parts: (t: Turn) => readonly { part: string; folded: string }[], query: string): FindMatch[] {
    const q = foldCase(query);
    const out: FindMatch[] = [];
    if (!q) return out;
    for (const t of turns) {
        const pos = t.pos;
        for (const p of parts(t)) {
            let n = 0;
            for (let i = p.folded.indexOf(q); i >= 0; i = p.folded.indexOf(q, i + q.length)) {
                const match: FindMatch = { turnId: t.id, part: p.part, n: n++ };
                if (pos) match.pos = pos;
                out.push(match);
                if (out.length >= MAX_MATCHES) return out;
            }
        }
    }
    return out;
}
