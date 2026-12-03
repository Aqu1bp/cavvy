import type { Rpc } from "./rpc";

/** What the Browser pane uses of its connection. */
export type BrStream = Pick<Rpc, "state" | "connect" | "close" | "onState" | "onEvent" | "onFrame" | "notify" | "call">;
/** What the Simulator pane uses of its connection. */
export type SimStream = Pick<Rpc, "state" | "connect" | "close" | "onState" | "onEvent" | "onSimulatorFrame" | "notify" | "call">;
