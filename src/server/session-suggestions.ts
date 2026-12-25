// The tasks this session suggests and those its agent has already heard about.
import type { Wire } from "../util/wire";
import { applyAction, knownNote, knownRefusal, pendingCount, refusal, shownSuggestions, SUGGEST_LIMITS, SuggestionError, type KnownSuggestion, type SuggestionInput, type SuggestionRecord } from "../agent/suggestions";
import type { SessionState, SuggestionAction, SuggestionState } from "./protocol";
import type { Agent } from "../agent/agent";
import type { Session } from "../agent/session";
import { RpcError } from "../util/rpc-error";

/** A suggestion after a window's action on it, or why it can't be. */
export function suggestionAfter(r: SuggestionRecord | undefined, a: Wire<SuggestionAction>): SuggestionRecord {
    if (!r || r.state === "withdrawn") throw new RpcError("That suggestion is gone.", "not_found");
    try {
        return applyAction(r, a);
    } catch (e) {
        if (e instanceof SuggestionError) throw new RpcError(e.message, e.code);
        throw e;
    }
}

interface SessionSuggestionsHost {
    session: Pick<Session, "meta" | "suggestions" | "setSuggestion" | "suggestionAt">;
    guest(): boolean;
    enabled(): boolean;
    offered(): boolean;
    agent(): Pick<Agent, "addReminder"> | undefined;
    turnId(): string | undefined;
    suggestedIn(): KnownSuggestion[];
    setState(patch: Pick<SessionState, "suggestions">): void;
    suggestionsKept(): void;
    sessionChanged(): void;
}

export class SessionSuggestions {
    constructor(private readonly host: SessionSuggestionsHost) {}

    /** Suggestions made since the turn started (startTurn), by id: the done notification's count. */
    private turnSuggested: string[] = [];
    /** SuggestTask's 3 a turn: how many in the turn shown now (a queued message the run takes up is a turn of its own). */
    private suggestCap = { turn: undefined as string | undefined, n: 0 };

    /** Pending suggestions: the sidebar's count. */
    get count(): number {
        return pendingCount(this.host.session.suggestions.values());
    }

    suggest(s: SuggestionInput, id: string): { ok: true } | { error: string } {
        // A session that runs tools for one on another machine has no card of its own to show.
        if (this.host.guest()) return { error: "Tasks can't be suggested from here. Mention the problem in your reply instead." };
        // Turned off since this agent was given the tool (a CLI keeps its list for the session).
        if (!this.host.enabled()) return { error: "The user has turned suggested tasks off. Mention the problem in your reply instead." };
        // The same call again (a retry): it's there already.
        const had = this.host.session.suggestions.get(id);
        if (had && had.state !== "withdrawn") return { ok: true };
        if (this.suggestCap.turn !== this.host.turnId()) this.suggestCap = { turn: this.host.turnId(), n: 0 };
        // This session's own, then what the other sessions in its repository have put to the user.
        const why = refusal(this.host.session.suggestions.values(), s.title, this.suggestCap.n) ?? knownRefusal(this.host.suggestedIn().filter((k) => k.session !== this.host.session.meta.id), s.title);
        if (why) return { error: why };
        this.suggestCap.n++;
        this.turnSuggested.push(id);
        this.host.session.setSuggestion({ id, ...s, at: Date.now(), state: "pending", ...this.host.session.suggestionAt() });
        // Its agent made it: it has the call in front of it.
        this.toldSuggested.add(`${this.host.session.meta.id}#${id}`);
        this.suggestionsChanged();
        return { ok: true };
    }

    private suggestionsChanged() {
        this.host.setState({ suggestions: shownSuggestions(this.host.session.suggestions.values()) });
        this.host.suggestionsKept();
        this.host.sessionChanged();
    }

    /**
     * What its agent knows is already suggested, as `session#id`: what it was told (tell) and what it made
     * itself. Emptied by a compaction, its CLI's own too, which takes both out of its context.
     */
    private toldSuggested = new Set<string>();

    /** Suggestions of `session`'s its agent already knows of, by another note (a started task's: engine.ts). */
    knows(session: string, ids: string[]) {
        for (const id of ids) this.toldSuggested.add(`${session}#${id}`);
    }

    /**
     * Before a prompt goes to its agent: what's already suggested in its repository that it doesn't know of, as a note
     * beside the prompt. The other sessions' (each once), and after a compaction or in a session opened again, its
     * own. Nothing to tell, nothing sent.
     */
    tell() {
        // One that sorts them reads them all.
        if (this.host.session.meta.sorts) return;
        const agent = this.host.agent();
        if (!agent || !this.host.offered() || this.host.guest() || !this.host.enabled()) return;
        // Its own are kept as they change; a session opened from its file says them again here (a compare, no write).
        this.host.suggestionsKept();
        // Not the one this session was started to do.
        const own = this.host.session.meta.suggestedBy?.key;
        // As many as one note takes, the latest: the rest with the next prompt.
        const news = this.host.suggestedIn()
            .filter((k) => own !== `${k.session}#${k.id}` && !this.toldSuggested.has(`${k.session}#${k.id}`))
            .sort((a, b) => a.at - b.at)
            .slice(-SUGGEST_LIMITS.told);
        const note = knownNote(news, this.host.session.meta.id);
        if (!note) return;
        for (const k of news) this.toldSuggested.add(`${k.session}#${k.id}`);
        agent.addReminder(note);
    }

    /** A window's action on a suggestion's card (session.suggestion): the suggestion as it is after it. */
    act(suggestionId: string, a: Wire<SuggestionAction>): SuggestionState {
        const r = this.host.session.suggestions.get(suggestionId);
        const next = suggestionAfter(r, a);
        if (next !== r) {
            this.host.session.setSuggestion(next);
            this.suggestionsChanged();
        }
        return shownSuggestions([next])[0]!;
    }

    /**
     * Opened again: a start left halfway (a window that claimed one and was gone before it said how it went) is
     * started where a session here took it (`startedHere`), and waits for the user again where none did.
     */
    settleStarting(startedHere: (key: string) => { sessionId: string; title: string; cwd: string } | "running" | undefined) {
        let changed = false;
        for (const r of [...this.host.session.suggestions.values()]) {
            // A fresh claim's start may still be under way: only one gone quiet is settled (as claim takes it over then).
            if (r.state !== "starting" || Date.now() - (r.claimedAt ?? 0) < SUGGEST_LIMITS.staleClaimMs) continue;
            const s = startedHere(`${this.host.session.meta.id}#${r.id}`);
            // Still being made here: how it went is said when it's done.
            if (s === "running") continue;
            this.host.session.setSuggestion(s ? { ...r, state: "started", started: { ...s, at: Date.now() } } : { ...r, state: "pending" });
            changed = true;
        }
        if (changed) this.suggestionsChanged();
    }

    startTurn() {
        this.turnSuggested = [];
    }

    pendingThisTurn() {
        return this.turnSuggested.filter((id) => this.host.session.suggestions.get(id)?.state === "pending").length;
    }

    compacted() {
        this.toldSuggested.clear();
    }
}
