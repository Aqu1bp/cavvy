// Who drafted a commit message, pull request text or branch name, as Generate's and Suggest's tooltips name it.
import { expect, test } from "bun:test";
import { defaultRef, favoriteModels, modelSearch, pickerGroups, reviewerGroups, unlistedModel } from "../gui/src/lib/model-catalog";
import { readFileSync } from "fs";

function load(groups: { provider: string; providerName: string; models: { ref: string; id: string; name?: string }[] }[]) {
    let source = readFileSync(new URL("../gui/src/lib/model-name.ts", import.meta.url), "utf8");
    source = source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
    const code = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
    const deps = { modelsFor: () => groups, named: (m: { name?: string; id: string }) => m.name || m.id, shortModelRef: (r: string) => r.slice(r.indexOf(":") + 1) };
    return new Function(...Object.keys(deps), `${code}\nreturn draftedBy;`)(...Object.values(deps)) as (ref: string) => string;
}

test("a model whose name doesn't say whose it is is named with its provider", () => {
    const draftedBy = load([
        { provider: "claude-code", providerName: "Claude Code", models: [{ ref: "claude-code:default", id: "default", name: "Default (recommended)" }, { ref: "claude-code:sonnet", id: "sonnet", name: "Sonnet (1M context)" }] },
        { provider: "mock", providerName: "Mock (demo)", models: [{ ref: "mock:mock-haiku", id: "mock-haiku", name: "Mock Haiku" }] },
    ]);
    expect(draftedBy("claude-code:default")).toBe("Claude Code (Default)");
    expect(draftedBy("claude-code:sonnet")).toBe("Claude Code (Sonnet, 1M context)");
    expect(draftedBy("claude-code:typed-by-hand")).toBe("Claude Code (typed-by-hand)");
    expect(draftedBy("mock:mock-haiku")).toBe("Mock Haiku");
    expect(draftedBy("mock:other")).toBe("Mock (other)");
    expect(draftedBy("gone:some-model")).toBe("some-model");
});

test("a missing provider falls back to Automatic once the list arrives, while typed ids stay valid", () => {
    const groups = [{ provider: "mock", providerName: "Mock", billing: "local" as const, status: "ok" as const, models: [
        { ref: "mock:auto", name: "Auto", id: "auto", provider: "mock" },
        { ref: "mock:old", name: "Old", id: "old", provider: "mock", deprecated: true },
    ] }];
    const settings = { model: "gone:old", autoModel: "mock:auto" };
    expect(defaultRef(settings, [])).toBe(settings.model);
    expect(defaultRef(settings, groups)).toBe(settings.autoModel);
    expect(defaultRef({ autoModel: "mock:auto" }, groups)).toBe("mock:auto");
    expect(defaultRef({ ...settings, model: "mock:typed" }, groups)).toBe("mock:typed");
    expect(pickerGroups(groups, "mock:old")[0]!.models).toHaveLength(2);
    expect(pickerGroups(groups, "mock:auto")[0]!.models).toHaveLength(1);
});

test("search keeps provider order and full aliases while favorite rows keep saved order", () => {
    const groups = ["First", "Second"].map((provider) => ({
        provider, providerName: "Example " + provider, billing: "local" as const, status: "ok" as const,
        models: [
            { provider, ref: provider + ":auto", name: "Sky (cloud-7)", id: "auto" },
            { provider, ref: provider + ":old", name: "Sky Blue", id: "old", deprecated: true },
        ],
    }));
    const available = pickerGroups(groups, "First:old");
    const search = modelSearch(available);
    const refs = (q: string) => search(q).flatMap(({ g, rows }) => rows.map((i) => g.models[i]!.ref));
    expect(refs("sky")).toEqual(["First:auto", "First:old", "Second:auto"]);
    expect(refs("cLd7")).toEqual(["First:auto", "Second:auto"]);
    expect(refs("Second")).toEqual(["Second:auto"]);
    expect(refs("aut")).toEqual(["First:auto", "Second:auto"]);
    expect(refs("Sky Blue")).toEqual(["First:old"]);
    expect(refs("🌿")).toEqual([]);
    expect(favoriteModels(available, ["Second:auto", "First:old", "Second:old", "First:auto"]).map((m) => m.ref))
        .toEqual(["Second:auto", "First:old", "First:auto"]);
});

test("a saved reviewer that can no longer be selected keeps its name even if the model is still listed", () => {
    const groups = ["claude-code@router", "api", "gone"].map((provider) => ({
        provider, providerName: provider, billing: "api" as const, status: "ok" as const,
        models: [{ provider, ref: `${provider}:sample`, name: "Example", id: "sample" }],
    }));
    expect(reviewerGroups(groups, undefined)).toEqual([]);
    const choices = reviewerGroups(groups, [
        { id: "claude-code", name: "CLI", kind: "agent", configured: true, requiresKey: false },
        { id: "api", name: "API", kind: "responses", configured: true, requiresKey: true },
    ]);
    expect(choices).toEqual([groups[1]!]);
    expect(unlistedModel("api:sample", choices, groups)).toBeUndefined();
    expect(unlistedModel("claude-code@router:sample", choices, groups)).toEqual({ name: "Example", provider: "claude-code@router" });
    expect(unlistedModel("gone:sample", choices, groups)).toEqual({ name: "Example", provider: "gone" });
    expect(unlistedModel("removed:other", choices, groups)?.unavailable).toBe(true);
});
