// A late title can't replace a name the user chose or reach a closed session.
import { expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";

isolate();
const { SessionTitles } = await import("../src/server/session-titles");
const { Session } = await import("../src/agent/session");

function fixture(answer: (signal: AbortSignal) => Promise<string>) {
    const session = Session.create(tempDir(), { persist: false });
    const seen: string[] = [];
    const titles = new SessionTitles({
        session, hasClient: () => true, title: async (_, prompt, ask) => (await ask([prompt]))[0],
        log() {}, failed() {}, suggestionsKept() {}, sessionChanged() {}, setState: (p) => seen.push(p.title!),
        ready: async () => {}, closed: () => false,
        smallTarget: async () => ({ model: { provider: "mock", id: "small" }, client: { listModels: async () => [], stream: async () => { throw new Error("unused"); } } }),
        complete: (_, __, signal) => answer(signal), oneOffRefused: () => undefined,
    });
    return { titles, seen };
}

test("three failed attempts use the first prompt and preserve a manual rename", async () => {
    const { titles, seen } = fixture(async () => { throw new Error("offline"); });
    await titles.generate("fix slow startup");
    await titles.generate("something else");
    expect(seen).toEqual([]);
    await titles.generate("third request");
    expect(seen).toEqual(["Fix slow startup"]);
    const manual = fixture(async () => "Model title");
    const pending = manual.titles.generate("first request");
    manual.titles.rename("My title");
    await pending;
    expect(manual.seen).toEqual(["My title"]);
});

test("closing aborts an unshared request and ignores its late answer", async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const reply = Promise.withResolvers<string>();
    const { titles, seen } = fixture((signal) => {
        started.resolve(signal);
        return reply.promise;
    });
    const done = titles.generate("fix slow startup");
    const signal = await started.promise;
    titles.dispose();
    expect(signal.aborted).toBe(true);
    reply.resolve("Late title");
    await done;
    expect(seen).toEqual([]);
});
