// What the server tells the windows unasked.
import type { ThemeEntry } from "../../themes/format";
import type { CliSignIn, PlanLimits, ServedModel } from "./accounts";
import type { AppUpdateInfo, KeybindingsFile, ThemeReplaced } from "./app";
import type { WireFile } from "./common";
import type { BrowserState, SimulatorState } from "./devices";
import type { PhonesState } from "./phones";
import type { LentSession, MachineOverview, ServerProblem } from "./servers";
import type { SessionOp } from "./session";
import type { SessionSummary } from "./session-list";

export type ServerEvent =
    /** A step of what's being done to a server (servers.add, servers.update, servers.connect), for the window that asked. */
    | { type: "servers.progress"; name: string; text: string; percent?: number }
    /** A server this Cavvy is connected to came back, is being reached again, or is gone (to every window). */
    | { type: "servers.link"; name: string; state: "connected" | "reconnecting" | "stopped"; problem?: ServerProblem }
    /** How a server is reached changed, or its sessions were listed anew (servers.overview), to the windows that asked for them. */
    | { type: "servers.overview"; machine: MachineOverview; seq?: number }
    /**
     * One session on a server changed (`session`), went (`remove`: its id), is still there and no longer among
     * those listed here (`unlisted`), or was deleted here while the server was away and not there yet (`hidden`),
     * to the same windows.
     */
    | { type: "servers.session"; name: string; session?: SessionSummary; remove?: string; unlisted?: string; hidden?: string; seq?: number }
    /**
     * What a session on another machine has to tell its user, for one window to show: `name` is the server's, and
     * left out when it's this computer's own session, told to a window that's on a server. No `sessionId` ("") when
     * it's said for several at once (more of them ask than are passed on one by one). `lent`: it's this computer
     * that asks, for a session there that uses a tool it lends: the server itself says nothing of it.
     */
    | { type: "servers.notify"; name?: string; sessionId: string; kind: "done" | "permission" | "question" | "plan" | "error"; title: string; body: string; lent?: true }
    /** What this machine has for a server's session that's lent its tools changed (offers.session), to its windows that are on that server. */
    | { type: "offers.session"; name: string; sessionId: string; lent: LentSession }
    /**
     * A session here calls a tool the connected machine lends (offers.set): that machine runs it, through its own
     * checks, and answers with offers.result. offers.cancel: the call was given up here.
     */
    | { type: "offers.call"; callId: string; tool: string; input: Record<string, unknown>; mode?: string; session: { id: string; title: string } }
    | { type: "offers.cancel"; callId: string }
    /** On a server, to the user's own computer: what a session here asks about the user's other machines' sessions (src/server/far-peers.ts). */
    | { type: "peers.call"; callId: string; op: string; params: Record<string, unknown> }
    /** A session's browser changed: its tabs, who drives them, or whether it runs (sent to the windows that have the session open). */
    | { type: "browser.state"; sessionId: string; state: BrowserState }
    /**
     * A frame of the current tab, for a window watching it (browser.watch), sent after it acknowledges receipt of the last (browser.ack).
     * `data`: a JPEG frame, base64 on the legacy RPC connection; `width` and `height`: the page's size in CSS pixels, which a click's coordinates are in.
     */
    | { type: "browser.frame"; sessionId: string; frameId: string; tab: number; data: string; width: number; height: number }
    /** A session's simulator changed: its device, whether it runs, the devices there are (sent to the windows that have the session open). */
    | { type: "simulator.state"; sessionId: string; state: SimulatorState }
    /**
     * A picture of the session's simulator screen, for a window watching it (simulator.watch), sent after it acknowledges the last
     * (simulator.ack). `data`: a JPEG, binary on the picture socket and base64 on the RPC connection; `width` and `height`:
     * the screen's size in device pixels (the picture may be smaller). `video`: `data` is one of a video's (HEVC, each NAL unit after
     * its length), for one that asked for it; `key` needs none before it, and `sets` are the parameter sets it's decoded with (base64).
     */
    | { type: "simulator.frame"; sessionId: string; frameId: string; data: Uint8Array | string; width: number; height: number; video?: { key: boolean; sets?: string[] } }
    /**
     * `pos`: where in the shell's output this ends (the window gives it back to
     * terminal.attach). `reset`: the window's screen is to be reset before `data`,
     * which replays all the output kept.
     */
    /** The phones let in, the pairing code on screen or who's connected changed (phones.state). */
    | { type: "phones.changed"; state: PhonesState }
    /** An agent added or removed a server (ServerAdd, ServerRemove): how many this machine knows now. */
    | { type: "servers.changed"; count: number }
    | { type: "terminal.data"; id: string; data: string; pos: number; reset?: boolean }
    | { type: "terminal.exit"; id: string; exitCode: number }
    /** Another connection with this window's key (a copy of the window) attached the terminal: it's shown there now. */
    | { type: "terminal.moved"; id: string }
    | { type: "session.ops"; sessionId: string; seq: number; ops: SessionOp[] }
    /** `seq` (here and on the servers' list events): its place among the changes to the lists a window keeps (Engine.listSeq). */
    | { type: "sessions.upsert"; session: SessionSummary; seq?: number }
    | { type: "sessions.remove"; id: string; seq?: number }
    /** Its runtime was closed under the window (a delete that failed): open it again for a fresh snapshot, keeping the draft and view. */
    | { type: "session.reload"; sessionId: string }
    | {
          type: "notify";
          sessionId: string;
          /** background: a background task ended on its own (task says which, and how). */
          kind: "done" | "permission" | "question" | "plan" | "error" | "background";
          title: string;
          body: string;
          /** Names what it's about: one notification per tag (a background task's). */
          tag?: string;
          task?: { id: string; outcome: "done" | "failed" | "stopped" };
      }
    | { type: "toast"; level: "info" | "warn" | "error"; message: string }
    /** What goes back into the session's input box (unsent messages after an interrupt, a rewound prompt). */
    /** `after`: after what's typed in the composer (a steer handed back), not before it. */
    | { type: "draft"; sessionId: string; text: string; images?: { mediaType: string; data: string }[]; files?: WireFile[]; after?: true }
    | { type: "models.changed" }
    /** A CLI's sign-in started with providers.signIn, to the windows that asked: how it stands (`view`), or how it ended. */
    | ({ type: "providers.signIn" } & CliSignIn)
    /** A project's scripts changed (in any window); `project` is ProjectScripts.project. */
    | { type: "scripts.changed"; project: string }
    /** What the list says of suggested tasks changed, or a session began or stopped sorting them. */
    | { type: "suggestions.changed" }
    /** An agent CLI reported where the user's plan stands. */
    | { type: "limits"; limits: PlanLimits }
    /** A CLI served an alias as this model on this account (the model limits that cover it): ServedModel. */
    | { type: "served"; served: ServedModel }
    /** The keybindings file was saved, created or deleted. */
    | { type: "keybindings.changed"; keybindings: KeybindingsFile }
    /** A theme file in ~/.cavvy/themes was saved, added or deleted: the whole list, checked. */
    | { type: "themes.changed"; themes: ThemeEntry[] }
    /**
     * An agent asked to show a theme (or none, null). `entry`: the one it just saved, ahead of the folder's watch.
     * The window answers with themes.report under `request` once it's drawn it.
     */
    | { type: "theme.apply"; id: string | null; entry?: ThemeEntry; request: string; replaced?: ThemeReplaced }
    /** The desktop app's update state changed: a check finished, an update started, moved on or ended. */
    | { type: "app.update"; info: AppUpdateInfo };
