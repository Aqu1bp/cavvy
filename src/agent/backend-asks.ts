// What an agent CLI asks the user in its turn: permissions, questions, a plan. Each goes to Cavvy's own cards, and what
// was said is kept in the history.
import type { BackendPermission, PermissionAnswer, SessionHost, TurnSink } from "../backends/types";
import { attachedAsText } from "../providers/files";
import type { AnsweredQuestion } from "../server/protocol";
import { answeredQuestion } from "../tools/meta-tools";
import { redact } from "../util/redact";
import type { AgentOptions } from "./agent";
import type { Declined } from "./backend-events";
import { askedCall, askedPlan, askedQuestions, type AskedQuestion } from "./asked";
import type { AskedNotes } from "./asked-notes";
import type { BackendPermissions } from "./backend-permissions";

/** What it needs of the agent. */
export interface BackendAsksHost {
    readonly asked: Pick<AskedNotes, "noteAsked">;
    readonly asks: Pick<BackendPermissions, "backendPermission">;
    readonly lifetime: Pick<AbortController, "signal">;
    readonly o: Pick<AgentOptions, "host">;
    runningCliTasks(): { provider: string; accountId: string }[];
}

/** The turn it asks in. */
export interface AskingTurn {
    provider: string;
    name: string;
    signal: AbortSignal;
    over(): boolean;
}

export class BackendAsks {
    /** The CLI's own session, for what it asks (noteAsked): this one's, whichever model or account the session is on by then. */
    thread?: string;
    /** The user said no to one of its calls: the turn ends. */
    declined = false;

    constructor(private readonly host: BackendAsksHost, private readonly turn: AskingTurn) {}

    /** What ends a question: the turn's stop, or once that's over the session's (a background sub-agent still asks). */
    readonly signal = () => (this.turn.over() ? this.host.lifetime.signal : this.turn.signal);

    private readonly inTurn = () => !this.turn.over();

    private asker() {
        return { provider: this.turn.provider, name: this.turn.name, ...(this.thread ? { thread: this.thread } : {}) };
    }

    cards(): Pick<SessionHost, "permission" | "canAsk" | "askQuestions" | "approvePlan"> {
        return {
            permission: (req) => this.permission(req),
            canAsk: () => Boolean(this.host.o.host.ui.askQuestion) && !this.host.o.host.ui.unattended,
            askQuestions: (qs, shown) => this.questions(qs, shown),
            approvePlan: async (plan) => {
                const { ui } = this.host.o.host;
                if (!ui.approvePlan) return { approved: false, feedback: "This is a non-interactive run, so the plan can't be approved here. Give the complete plan as your final answer." };
                const r = await ui.approvePlan(plan);
                if (!r.unattended) this.host.asked.noteAsked(askedPlan(this.asker(), plan, r), this.inTurn);
                return r.feedback ? { ...r, feedback: redact(r.feedback) } : r;
            },
        };
    }

    /** A question that leaves the CLI working meanwhile, where the app can show one. */
    whileWorking(): TurnSink["askWhileWorking"] {
        const ask = this.host.o.host.ui.askWhileWorking;
        return ask && (async (q, work) => {
            const answers = await ask(q.question, q.options, work);
            this.host.asked.noteAsked(askedQuestions(this.asker(), [{ question: q.question, options: q.options, answers: answers?.map(redact) }]), this.inTurn);
            return answers;
        });
    }

    /** The user said no to a call of one of Cavvy's own tools, which this server checks itself. */
    servedDeclined(...said: Parameters<Declined>) {
        // Stopped, the prompt closed without an answer. And the CLIs of a session share its server: with another's
        // work still running, the call may be that one's.
        if (this.signal().aborted || this.host.runningCliTasks().some((t) => t.provider !== this.turn.provider)) return;
        this.host.asked.noteAsked(askedCall(this.asker(), ...said), this.inTurn);
    }

    private async permission(req: BackendPermission): Promise<PermissionAnswer> {
        // A background sub-agent's goes on past the turn (and Esc): only the session's end, or the backend
        // saying it no longer matters (req.signal: its sub-agent's turn ended), withdraws it.
        // A request the backend withdraws (req.signal) withdraws its prompt too.
        const own = req.background ? this.host.lifetime.signal : this.signal();
        const a = await this.host.asks.backendPermission(req, req.signal ? AbortSignal.any([own, req.signal]) : own, (...said) => this.host.asked.noteAsked(askedCall(this.asker(), ...said), this.inTurn));
        // A no to one of the backend's own sub-agents stops that one (the backend says so to it), not this turn;
        // nor does one the backend withdrew (it no longer waits for it). Nor is it a no at all when the turn
        // was stopped while it waited (Stop, or the app quitting): nobody answered, and the turn ends as
        // stopped, not as "declined".
        if (!a.allow && a.stop && !req.agentLabel && !req.signal?.aborted && !own.aborted) this.declined = true;
        return a;
    }

    private async questions(...[qs, shown]: Parameters<SessionHost["askQuestions"]>): Promise<string[][] | undefined> {
        const { ui } = this.host.o.host;
        if (!ui.askQuestion) return undefined;
        const out: string[][] = [];
        const answered: AnsweredQuestion[] = [];
        /** The agent's own questions, with what was answered: an MCP server's form is between the user and that server. */
        const told: AskedQuestion[] = [];
        try {
            for (const q of qs) {
                const kept: AskedQuestion = { question: q.question, options: q.options };
                if (q.attach) told.push(kept);
                // The CLI's answer is text: what's attached goes in it, framed in or where it's saved.
                if (q.attach && ui.askQuestionAttaching) {
                    const r = await ui.askQuestionAttaching(q.question, q.options, Boolean(q.multiSelect), "paths");
                    if (!r || (!r.answers.length && !r.attached.length)) return undefined;
                    kept.answers = r.answers.map(redact);
                    kept.files = r.attached.filter((p) => p.type === "file");
                    out.push([...kept.answers, ...attachedAsText(r.attached)]);
                    answered.push(answeredQuestion(q.question, r.answers, r.attached));
                    continue;
                }
                const a = await ui.askQuestion(q.question, q.options, Boolean(q.multiSelect));
                if (!a) return undefined;
                kept.answers = a.map(redact);
                out.push(a.map(redact));
                answered.push(answeredQuestion(q.question, a));
            }
            shown?.(answered);
            return out;
        } finally {
            if (told.length) this.host.asked.noteAsked(askedQuestions(this.asker(), told), this.inTurn);
        }
    }
}
