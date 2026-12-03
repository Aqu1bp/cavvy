// Whether a commit from the phone's commit sheet (app/commit.tsx) would land on the default branch or on none, so it
// offers a new branch instead. The machine says (GitChangesInfo.head `onDefault`, `detached`); an older one doesn't,
// and the desktop's rule decides (gui/src/lib/commit-dialog.ts commitWarning).

import type { GitChangesInfo } from "@shared/protocol";
import { commitWarning } from "../../../gui/src/lib/commit-dialog";

export function branchWarning(a: { repo?: boolean; head?: GitChangesInfo["head"]; defaultBase?: string } | undefined): string | undefined {
    if (!a?.repo) return undefined;
    const head = a.head;
    if (head && (head.onDefault !== undefined || head.detached !== undefined)) return head.detached ? "This commit won't be on a branch." : head.onDefault ? "This is the default branch." : undefined;
    return commitWarning(a);
}
