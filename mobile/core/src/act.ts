// The table of what the app does, by name: Swift calls these, and so do the rows and buttons of a page (page.ts).

type Params = Record<string, any>;
export const calls: Record<string, (p: Params) => unknown> = {};
export const act = (more: typeof calls) => void Object.assign(calls, more);

export function call(id: number, name: string, params: string) {
    const fn = calls[name];
    const run = async () => {
        if (!fn) throw new Error(`no action ${name}`);
        return fn(params ? JSON.parse(params) : {});
    };
    run().then(
        (v) => native.done(id, true, JSON.stringify(v ?? null)),
        (e) => native.done(id, false, JSON.stringify({ message: (e as Error)?.message ?? String(e), code: (e as { code?: string })?.code })),
    );
}
