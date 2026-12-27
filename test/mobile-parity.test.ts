// The phone runs the window's own code, so what the desktop can ask the phone can too, unless mobile/core/parity.ts
// says why not.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildCore } from "../mobile/core/build";
import { NOT_ON_PHONE } from "../mobile/core/parity";

const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "cavvy-core-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let bundle: Awaited<ReturnType<typeof buildCore>>;
beforeAll(async () => { bundle = await buildCore({ outdir: dir }); }, 30_000);

test("every method is asked by the phone or left out on purpose", () => {
    const protocol = readFileSync(join(root, "src/server/protocol.ts"), "utf8");
    const methods = [...protocol.slice(protocol.indexOf("export interface Methods {")).matchAll(/^    "([a-zA-Z.]+)": \{/gm)].map((m) => m[1]!);
    expect(methods.length).toBeGreaterThan(200);
    const core = readFileSync(bundle.path, "utf8");
    const asked = (m: string) => core.includes(`"${m}"`);
    expect(methods.filter((m) => !asked(m) && !NOT_ON_PHONE[m])).toEqual([]);
    // Nothing listed that's gone, or that the phone has since come to ask.
    expect(Object.keys(NOT_ON_PHONE).filter((m) => !methods.includes(m) || asked(m))).toEqual([]);
});

// Existing imports of helpers that still live beside desktop views. Move a
// helper to lib or state when touching it, and remove that edge here.
test("phone and shared state acquire no new desktop view dependencies", () => {
    const edges = bundle.components.map((edge) => edge.replaceAll("\\", "/")).sort().filter((edge) => !edge.includes("(from gui/src/components/"));
    expect(edges).toEqual([
        "components/Accounts (from mobile/core/src/views/providers.ts)",
        "components/CliEnv (from mobile/core/src/views/providers.ts)",
        "components/FileFinder (from mobile/core/src/views/files.ts)",
        "components/GitBranches (from gui/src/state/ui.ts)",
        "components/GitBranches (from mobile/core/src/views/git.ts)",
        "components/GoalTab (from mobile/core/src/views/session.ts)",
        "components/Header (from mobile/core/src/views/session.ts)",
        "components/ModePicker (from mobile/core/src/views/session.ts)",
        "components/ModePicker (from mobile/core/src/views/settings.ts)",
        "components/ModelPicker (from gui/src/lib/model-name.ts)",
        "components/ModelPicker (from mobile/core/src/suggest.ts)",
        "components/ModelPicker (from mobile/core/src/views/models.ts)",
        "components/ModelPicker (from mobile/core/src/views/session.ts)",
        "components/ModelPicker (from mobile/core/src/views/settings.ts)",
        "components/ModelPicker (from mobile/core/src/views/suggested.ts)",
        "components/OtherMachines (from mobile/core/src/servers-ui.ts)",
        "components/PlanDialogs (from mobile/core/src/views/dialogs.ts)",
        "components/Plugins (from mobile/core/src/views/plugins.ts)",
        "components/PublishDialog (from mobile/core/src/views/git.ts)",
        "components/ReviewPane (from mobile/core/src/views/changes.ts)",
        "components/RowExtras (from mobile/core/src/actions.ts)",
        "components/ScheduleTab (from mobile/core/src/views/session.ts)",
        "components/Setup (from gui/src/state/app.ts)",
        "components/Sidebar (from mobile/core/src/views/sessions.ts)",
        "components/StepsTray (from mobile/core/src/views/session.ts)",
        "components/ThemeBackdrop (from gui/src/state/theme-events.ts)",
        "components/TurnView (from mobile/core/src/views/turn.ts)",
        "components/UsageView (from mobile/core/src/views/usage.ts)",
        "components/WorktreeDialogs (from mobile/core/src/views/dialogs.ts)",
        "components/WorktreeDialogs (from mobile/core/src/views/home.ts)",
        "components/blocks/Activity (from mobile/core/src/rows.ts)",
        "components/blocks/Activity (from mobile/core/src/views/inside.ts)",
        "components/blocks/Activity (from mobile/core/src/views/session.ts)",
        "components/blocks/Activity (from mobile/core/src/views/step.ts)",
        "components/blocks/Notices (from mobile/core/src/rows.ts)",
        "components/github/Side (from mobile/core/src/views/github.ts)",
        "components/github/bits (from mobile/core/src/views/github.ts)",
    ]);
});
