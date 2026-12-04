import type { GitScope } from "@shared/protocol";

/** The review pane's views: what git says changed, or only what Cavvy's edit tools did. */
export type ReviewScope = GitScope | "cavvy";
