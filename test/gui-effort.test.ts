// The effort slider: which levels a model takes, how keys and the pointer move
// along them (lib/effort.ts), and the EffortSlider control itself
// (fixtures/gui-effort-bars.ts, real Solid reactivity in an in-memory DOM).
import { expect, test } from "bun:test";
import { EFFORTS, effortAt, effortBeside, effortKey, effortLevels, effortOf, effortOn, effortStep, effortSteps, takesEffort } from "../gui/src/lib/effort";
import { effortPreferences, EFFORTS as settings, isEffortDepth, listedEfforts, type Effort } from "../src/config/effort";
import { savedEffort } from "../gui/src/lib/saved-effort";

test("the slider and terminal agree on selectable efforts, including persistent only where supported", () => {
    expect(EFFORTS.map((e) => e.id)).toEqual(settings);
    for (const effortLevelsOfModel of [undefined, [], ["max", "low"], ["persistent", "low", "max"]] as (Effort[] | undefined)[]) {
        const model = { effortLevels: effortLevelsOfModel };
        const offered = effortPreferences(model).filter((e) => listedEfforts(model).includes(e));
        expect(effortLevels(model).map((e) => e.id)).toEqual(offered);
        expect(effortPreferences(model)).toContain("medium");
        expect(effortPreferences(model).includes("persistent")).toBe(Boolean(effortLevelsOfModel?.includes("persistent")));
    }
    expect(settings.filter(isEffortDepth)).toEqual(["low", "medium", "high", "xhigh", "max"]);
});

const key = (k: string, mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey", boolean>> = {}) => ({ key: k, metaKey: false, ctrlKey: false, altKey: false, ...mods });

test("a model's levels: the ones it names, in order; none named means all five", () => {
    expect(effortLevels(undefined).map((e) => e.id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(effortLevels({ effortLevels: [] }).map((e) => e.id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(effortLevels({ effortLevels: ["max", "low", "high"] }).map((e) => e.id)).toEqual(["low", "high", "max"]);
    expect(takesEffort(undefined)).toBe(false);
    expect(takesEffort({ supportsReasoning: false })).toBe(false);
    expect(takesEffort({ supportsReasoning: true })).toBe(true);
    expect(takesEffort({ effortLevels: ["low"] })).toBe(true);
    // The glyph fills by the level's place among all five, whatever the model takes.
    expect(effortOf("xhigh")?.lv).toBe(4);
    expect(effortOf(undefined)).toBeUndefined();
});

test("persistent: only on a model that lists it; elsewhere it's that model's default", () => {
    const astra = { effortLevels: ["low", "max", "ultra", "persistent"] as never };
    expect(effortLevels(astra).map((e) => e.id)).toEqual(["low", "max", "persistent"]);
    expect(effortOn(astra, "persistent")).toBe("persistent");
    for (const m of [undefined, {}, { effortLevels: [] }, { effortLevels: ["low", "max"] as never }]) expect(effortOn(m, "persistent")).toBeUndefined();
    // A step is left as it was.
    expect(effortOn({ effortLevels: ["low"] }, "max")).toBe("max");
    expect(EFFORTS.at(-1)?.id).toBe("persistent");
});

test("keys: arrows step and stop at the ends, Home/End jump, 1-n pick, anything else is left alone", () => {
    expect(effortKey(key("ArrowRight"), 1, 4)).toBe(2);
    expect(effortKey(key("ArrowUp"), 1, 4)).toBe(2);
    expect(effortKey(key("ArrowLeft"), 1, 4)).toBe(0);
    expect(effortKey(key("ArrowDown"), 1, 4)).toBe(0);
    expect(effortKey(key("ArrowRight"), 3, 4)).toBe(3);
    expect(effortKey(key("ArrowLeft"), 0, 4)).toBe(0);
    // Nothing picked yet (the model's default): right starts at the bottom, left at the top.
    expect(effortKey(key("ArrowRight"), -1, 4)).toBe(0);
    expect(effortKey(key("ArrowLeft"), -1, 4)).toBe(3);
    expect(effortKey(key("Home"), 2, 4)).toBe(0);
    expect(effortKey(key("End"), 0, 4)).toBe(3);
    expect(effortKey(key("1"), 3, 4)).toBe(0);
    expect(effortKey(key("4"), 0, 4)).toBe(3);
    expect(effortKey(key("5"), 0, 4)).toBeUndefined();
    expect(effortKey(key("0"), 0, 4)).toBeUndefined();
    expect(effortKey(key("Enter"), 0, 4)).toBeUndefined();
    expect(effortKey(key("a"), 0, 4)).toBeUndefined();
    // Shortcuts with modifiers (⌘1 picks a model elsewhere) aren't the bars'.
    for (const mod of ["metaKey", "ctrlKey", "altKey"] as const) expect(effortKey(key("2", { [mod]: true }), 0, 4)).toBeUndefined();
    expect(effortKey(key("ArrowRight"), 0, 0)).toBeUndefined();
});

test("the pointer: the nearest stop, clamped to the track", () => {
    // Four stops at 0, 33⅓, 66⅔ and 100.
    expect(effortAt(0, 0, 100, 4)).toBe(0);
    expect(effortAt(16.6, 0, 100, 4)).toBe(0);
    expect(effortAt(16.7, 0, 100, 4)).toBe(1);
    expect(effortAt(60, 0, 100, 4)).toBe(2);
    expect(effortAt(100, 0, 100, 4)).toBe(3);
    expect(effortAt(-40, 0, 100, 4)).toBe(0);
    expect(effortAt(500, 0, 100, 4)).toBe(3);
    expect(effortAt(150, 100, 100, 5)).toBe(2);
    // Stops from 20 in at either end (the thumb's middle can't go nearer): 20, 40, 60, 80.
    expect(effortAt(5, 0, 100, 4, 20)).toBe(0);
    expect(effortAt(31, 0, 100, 4, 20)).toBe(1);
    expect(effortAt(95, 0, 100, 4, 20)).toBe(3);
    // No room, or one stop: the first.
    expect(effortAt(10, 0, 0, 4)).toBe(0);
    expect(effortAt(10, 0, 40, 4, 20)).toBe(0);
    expect(effortAt(90, 0, 100, 1)).toBe(0);
});

test("persistent isn't a step, and turning it off goes back to the one before", () => {
    const astra = { effortLevels: ["low", "medium", "max", "persistent"], defaultEffort: "low" } as any;
    expect(effortSteps(astra).map((e) => e.id)).toEqual(["low", "medium", "max"]);
    expect(effortStep(astra, "max", "low")).toBe("max");
    expect(effortStep(astra, undefined, "low")).toBeUndefined();
    expect(effortStep(astra, "persistent", "max")).toBe("max");
    // Not known, or not one of this model's: its own default, else medium, else its first.
    expect(effortStep(astra, "persistent", undefined)).toBe("low");
    expect(effortStep(astra, "persistent", "high")).toBe("low");
    expect(effortStep({ ...astra, defaultEffort: undefined }, "persistent", undefined)).toBe("medium");
    expect(effortStep({ effortLevels: ["high", "persistent"] }, "persistent", undefined)).toBe("high");
});

test("Settings offers persistent, and says it's set, where the default model has it", () => {
    const models = [{ provider: "codex", models: [{ ref: "codex:astra", effortLevels: ["low", "persistent"] }, { ref: "codex:sol", effortLevels: ["low"] }] }, { provider: "api", models: [] }] as any;
    const saved = (m: any, s: any) => { const e = savedEffort(m, s); return [e.persistent, e.value]; };
    expect(saved(models, { model: "codex:astra", effort: "persistent" })).toEqual([true, "persistent"]);
    expect(saved(models, { model: "codex:sol", effort: "persistent" })).toEqual([false, undefined]);
    expect(saved(models, { model: "codex:sol", effort: "max" })).toEqual([false, "max"]);
    // Automatic is the model it picks; a set one that isn't listed isn't that.
    expect(saved(models, { autoModel: "codex:astra", effort: "low" })).toEqual([true, "low"]);
    expect(saved(models, { model: "codex:default", autoModel: "codex:astra", effort: "persistent" })).toEqual([false, undefined]);
    // Its provider gone: the automatic one, which a new session starts on.
    expect(saved(models, { model: "gone:x", autoModel: "codex:astra", effort: "persistent" })).toEqual([true, "persistent"]);
    // Only its models couldn't be listed: still that one's.
    expect(saved(models, { model: "api:x", autoModel: "codex:astra", effort: "low" })).toEqual([false, "low"]);
    // Not listed yet: as it's set.
    expect(saved([], { model: "codex:sol", effort: "persistent" })).toEqual([true, "persistent"]);
});

test("the effort word beside the model's name, unless the name says it already", () => {
    expect(effortBeside("Opus 5.5", "high")).toBe("high");
    expect(effortBeside("Opus 5.5", undefined)).toBe("default");
    // Claude Code's model "Default (recommended)" with no level set: not "Default (recommended) default".
    expect(effortBeside("Default (recommended)", undefined)).toBeUndefined();
    expect(effortBeside("Default (recommended)", "max")).toBe("max");
    // A word inside another isn't the word.
    expect(effortBeside("Maximal", "max")).toBe("max");
});

// Each runs its namesake in fixtures/gui-effort-bars.ts, in a browser-conditions
// process, so Solid's renderer and signals are the same copy.
const fixture = (name: string) =>
    test(name, () => {
        const pattern = `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
        const result = Bun.spawnSync([process.execPath, "--no-env-file", "--conditions=browser", "test", new URL("./fixtures/gui-effort-bars.ts", import.meta.url).pathname, "-t", pattern], { timeout: 15000 });
        const output = result.stderr.toString();
        expect({ code: result.exitCode, output }).toMatchObject({ code: 0 });
        expect(output).toContain(" 1 pass");
    });

fixture("EffortSlider: the knob at the value, a dot per level, hover grows the one a click would pick, applies on click and drag");
fixture("EffortSlider: persistent is an ∞ past the levels; pressing it again goes back, dragging off it doesn't");
fixture("EffortSlider: a secondary or middle press changes nothing and starts no drag");
fixture("the model picker's effort: a change the server refuses goes back to the level in force, and picking it again sends again (in a session and on Home)");
