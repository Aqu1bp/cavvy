// Every request there is, and how one travels.
import type { AccountsMethods } from "./accounts";
import type { AppMethods } from "./app";
import type { DevicesMethods } from "./devices";
import type { ServerEvent } from "./events";
import type { FilesMethods } from "./files";
import type { GitMethods } from "./git";
import type { GithubMethods } from "./github";
import type { McpMethods } from "./mcp";
import type { PhonesMethods } from "./phones";
import type { ProjectsMethods } from "./projects";
import type { LendingMethods, ServersMethods } from "./servers";
import type { SessionHistoryMethods, SessionTurnMethods } from "./session";
import type { SessionListMethods } from "./session-list";
import type { SuggestionsMethods } from "./suggestions";
import type { TerminalsMethods } from "./terminals";
import type { UsageMethods } from "./usage";

export const PROTOCOL_VERSION = 1;

export type Method = keyof Methods;

export type ParamsOf<M extends Method> = Methods[M]["params"];

export type ResultOf<M extends Method> = Methods[M]["result"];

export type ClientMessage = { id: number; method: Method; params: unknown };

export type ServerMessage = { id: number; result: unknown } | { id: number; error: { message: string; code?: string; folder?: string } } | { event: ServerEvent };

export interface Methods extends AccountsMethods, AppMethods, DevicesMethods, FilesMethods, GitMethods, GithubMethods, LendingMethods, McpMethods, PhonesMethods, ProjectsMethods, ServersMethods, SessionHistoryMethods, SessionListMethods, SessionTurnMethods, SuggestionsMethods, TerminalsMethods, UsageMethods {}
