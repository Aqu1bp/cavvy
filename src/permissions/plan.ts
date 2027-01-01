import type { PermissionMode } from "./mode-list";

/** The choices on a plan awaiting approval, in number-key order. The first is the phone's quick approval. */
export const PLAN_APPROVALS = [
    { mode: "acceptEdits", label: "Approve, auto-accept edits" },
    { mode: "default", label: "Approve, ask for edits" },
    { mode: "auto", label: "Approve in auto mode" },
] as const satisfies readonly { mode: PermissionMode; label: string }[];

export type PlanMode = (typeof PLAN_APPROVALS)[number]["mode"];
