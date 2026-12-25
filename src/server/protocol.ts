// The GUI protocol: what Cavvy server and the GUI say to each other over
// the WebSocket. Shared by both sides, so it must stay pure TypeScript: no
// Bun, Node or DOM imports (the GUI bundles this file).
//
// Requests:  client -> { id, method, params }      server -> { id, result } | { id, error }
// Events:    server -> { event }                   (session timelines, sidebar updates, notifications)
// Each area's types and requests are in protocol/, imported from here.

export * from "./protocol/common";
export * from "./protocol/timeline";
export * from "./protocol/interactions";
export * from "./protocol/session";
export * from "./protocol/session-list";
export * from "./protocol/suggestions";
export * from "./protocol/projects";
export * from "./protocol/accounts";
export * from "./protocol/usage";
export * from "./protocol/git";
export * from "./protocol/github";
export * from "./protocol/files";
export * from "./protocol/terminals";
export * from "./protocol/devices";
export * from "./protocol/servers";
export * from "./protocol/phones";
export * from "./protocol/mcp";
export * from "./protocol/app";
export * from "./protocol/events";
export * from "./protocol/methods";
