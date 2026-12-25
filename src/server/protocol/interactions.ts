// What a session asks the user, and what they answer.
import type { PermissionModeId, ToolCategoryId, WireFile } from "./common";
import type { FileDiff } from "./timeline";

export interface PermissionOption {
    id: "yes" | "session" | "always" | "session-edits" | "no";
    label: string;
    /** Its button's words, when the label says more than a button needs (the project it's saved for): what it allows stays in them. */
    short?: string;
}

export interface PermissionInteraction {
    kind: "permission";
    id: string;
    toolId?: string;
    toolName: string;
    category?: ToolCategoryId;
    title: string;
    /** What it is, in a few words: "Run a shell command", "Edit file". */
    heading: string;
    /** Where it acts, under the heading: the page a browser call is on, the MCP server a tool is from. */
    where?: string;
    command?: string;
    description?: string;
    path?: string;
    url?: string;
    hosts?: string[];
    json?: string;
    diff?: FileDiff;
    preview?: string;
    summary?: string;
    dangerous?: boolean;
    reason?: string;
    classifierReason?: string;
    /** One plain-English line on what the action does and what makes it risky, written by a model; shown above the command. */
    plain?: string;
    /** How to label `plain` so it isn't taken for the command itself ("AI summary"). */
    plainLabel?: string;
    agentLabel?: string;
    /** The sub-agent asking (an AgentRun id), when one is. */
    agentId?: string;
    /** The secrets a command gets in its environment (run_with_secrets), by name. */
    secrets?: string[];
    options: PermissionOption[];
}

export interface QuestionInteraction {
    /** The agent is still working and can take the answer as it goes. */
    nonblocking?: boolean;
    kind: "question";
    id: string;
    toolId?: string;
    question: string;
    options: { label: string; description?: string }[];
    multi: boolean;
    /** Images and files can go with the answer. */
    attach?: boolean;
}

export interface PlanInteraction {
    kind: "plan";
    id: string;
    toolId?: string;
    plan: string;
}

/** The agent asks the user to type in a secret (RequestSecret). `name` and `purpose` are the model's words. */
export interface SecretInteraction {
    kind: "secret";
    id: string;
    toolId?: string;
    /** The environment variable it becomes. */
    name: string;
    purpose: string;
}

/**
 * Cavvy asks before something an agent set in motion that spends money or can't be taken back (creating a server,
 * deleting one). Asked in every permission mode: no mode, rule or reviewer answers it for the user.
 */
export interface ConfirmInteraction {
    kind: "confirm";
    id: string;
    toolId?: string;
    /** The question, without its mark: "Create a server for $12/month". */
    title: string;
    /** What it's about, as label and value: Name, Where, Size, System. */
    facts?: [string, string][];
    /** Commands that run on yes, as they'll run. */
    commands?: string[];
    /** The buttons: the one that goes ahead, one that asks for something else ("Change…"), and the way out. */
    yes: string;
    other?: string;
    no: string;
    /** Yes destroys something. */
    danger?: boolean;
}

/** One sign-in in a card that offers several (a new server's): what it is, and whether it's done. */
export interface SignInRow {
    target: string;
    name: string;
    /** "in": signed in (as `who`, when its CLI says). "none": its CLI isn't installed there. */
    state: "out" | "in" | "none";
    who?: string;
}

/**
 * Cavvy asks the user to sign in to something (RequestSignIn, or a feature that found it signed out) and runs
 * that sign-in itself. The card changes while it waits: the same id, sent again with what's new.
 */
export interface SignInInteraction {
    kind: "signin";
    id: string;
    toolId?: string;
    /** The server it happens on, by its name here. Left out: the machine this session runs on. */
    machine?: string;
    /** More than one to sign in to: the list, shown while `step` is "list". */
    rows?: SignInRow[];
    /** What is being signed in to now: its recipe's id and its name ("GitHub"). */
    target?: string;
    name?: string;
    /**
     * - list: `rows`, each with its own Sign in.
     * - ask: Sign in, Use a token (`canToken`), Later.
     * - browser: the CLI waits for the browser (`url` to open it again; `open`: nothing opened it, so the card must).
     * - code: `code` to enter at `url`.
     * - paste: the page at `url` gives a code to paste back.
     * - token: a masked field (`tokenUrl`: where to make one).
     * - typed: the CLI asks at a prompt; `term` is what it shows.
     * - command: nothing Cavvy can run itself; `command` is for the user to run in a terminal.
     */
    step: "list" | "ask" | "browser" | "code" | "paste" | "token" | "typed" | "command";
    /** One line under the question, where the risk is real ("Agents there can push as you"). */
    warning?: string;
    canToken?: boolean;
    /**
     * The page ends by calling this port on the CLI's machine, which isn't the one with the browser: the window brings
     * it over (servers.forward) and says so (action "port") before the link is offered.
     */
    forward?: number;
    url?: string;
    /** `url` without its scheme and query, to show ("github.com/login/device"). */
    site?: string;
    open?: boolean;
    code?: string;
    /** The code is no longer good: a new one is needed. */
    expired?: boolean;
    tokenUrl?: string;
    term?: string;
    command?: string;
    /** The terminal was opened with `command`: Done is offered. */
    ran?: boolean;
    /** May be kept for next time (a sign-in Cavvy didn't know). */
    canSave?: boolean;
    /** The CLI's own words on why it didn't work. */
    error?: string;
    /** The sign-in command ended without signing in: Try again starts it over. Without it, an error is about what was just entered, and the field still takes another. */
    ended?: boolean;
    /** Something is running that the card waits for (checking, sending the code). */
    busy?: boolean;
    /** Came from a list: Back returns to it. */
    back?: boolean;
}

export type SignInAction =
    | { action: "start" | "token" | "back" | "later" | "retry" | "ran" }
    | { action: "pick"; target: string }
    /** A pasted code or a token. */
    | { action: "submit"; value: string }
    /** Typed at the CLI's prompt. */
    | { action: "keys"; value: string }
    /** The user says they've run the command; `save` keeps it for next time. */
    | { action: "done"; save?: boolean }
    /** The window brought the card's `forward` port over, or couldn't (`error`). */
    | { action: "port"; error?: string };

export type Interaction = (PermissionInteraction | QuestionInteraction | PlanInteraction | SecretInteraction | SignInInteraction | ConfirmInteraction) & {
    /** When it was asked (ms since the epoch): how long it's been waiting, whenever the session is opened. */
    since?: number;
};

export type InteractionResponse =
    | { kind: "permission"; choice: PermissionOption["id"]; feedback?: string }
    /** `images`, `files`: what's attached to the answer, as session.send carries them (where the question takes them). */
    | { kind: "question"; answers?: string[]; images?: { mediaType: string; data: string }[]; files?: WireFile[] }
    | { kind: "plan"; approved: boolean; mode?: PermissionModeId; feedback?: string }
    /** No value: declined. The value goes to the session's memory and nowhere else. */
    | { kind: "secret"; value?: string }
    /** A step in the card, not an answer: the card stays until the sign-in is over. */
    | ({ kind: "signin" } & SignInAction)
    | { kind: "confirm"; choice: "yes" | "other" | "no" };
