// MCP servers of a session.
import type { McpApprovalInfo, McpListInfo, McpServerInfo, McpServerStatus } from "../../mcp/info";

/** One MCP resource as the composer's @ menu shows it; `mention` is what goes after the @. */
export interface McpResourceInfo {
    server: string;
    uri: string;
    name: string;
    title?: string;
    description?: string;
    mention: string;
}

export interface McpStatus {
    name: string;
    status: McpServerStatus;
    tools: number;
    /** Resources (and templates) and prompts it offers, when it offers any. */
    resources?: number;
    prompts?: number;
    error?: string;
    source: "settings" | "project";
    /** A project server's approval (no fingerprint: session.mcp has that). */
    approval?: McpApprovalInfo;
}

export type { McpApprovalInfo, McpListInfo, McpServerInfo, McpServerStatus };

export interface McpMethods {
    /** What the page of an MCP sign-in under way here ended with, brought by the machine with the browser: how it was taken (an HTTP status; 404 when no sign-in waits for it). */
    "mcp.callback": { params: { query: string }; result: { status: number } };
    /**
     * The session's folder's MCP servers, read again from settings and
     * .mcp.json (so what the terminal's /mcp did shows), each with what it
     * runs. With `name`, just that one, in full.
     */
    "session.mcp": { params: { id: string; name?: string }; result: McpListInfo };
    /** Approve a project server for exactly the configuration `fingerprint` names. If it changed since, nothing is saved: `approved` is false, with the fresh list. */
    "session.mcpApprove": { params: { id: string; name: string; fingerprint: string }; result: { approved: boolean; list: McpListInfo } };
    "session.mcpReject": { params: { id: string; name: string }; result: McpListInfo };
    "session.mcpRevoke": { params: { id: string; name: string }; result: McpListInfo };
    /** Read its configuration again and start it afresh, if it may run (a changed .mcp.json server asks again instead). */
    "session.mcpReconnect": { params: { id: string; name: string }; result: McpListInfo };
    /**
     * Start signing in to a remote server (OAuth): answers with the link to
     * open once it's ready. The sign-in finishes in the browser; the server's
     * status follows in session events, and a failure comes as a notice.
     */
    "session.mcpSignIn": { params: { id: string; name: string }; result: { url: string } };
    /** Forget a remote server's stored sign-in; it asks to sign in again. */
    "session.mcpSignOut": { params: { id: string; name: string }; result: McpListInfo };
    /** Connected servers' resources matching `query`, for the composer's @ menu. */
    "session.mcpResources": { params: { id: string; query: string }; result: McpResourceInfo[] };
}
