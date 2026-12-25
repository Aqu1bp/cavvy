// What a value from elsewhere (a file, another machine, another version) has to be before it's acted on. Pure: the
// windows use it too.

export type Test = (v: unknown) => boolean;
/**
 * What a value has to be: of a kind, a list of what each has to be, or the fields it can't be without ("name?": right
 * where it has one, and null clears it; "name~": the same in a patch, for what's never cleared).
 */
export type Shape = "string" | "number" | "boolean" | "object" | "array" | Test | readonly [Shape] | { readonly [field: string]: Shape | undefined };
export type ShapeOf<V> = Test | (V extends string ? "string" : V extends number ? "number" : V extends boolean ? "boolean" : V extends readonly (infer E)[] ? "array" | [ShapeOf<E>] : V extends object ? "object" | Needed<V> : never);
export type Needed<E, Name = never> = { [K in keyof E & string as K extends Name ? never : K | `${K}?` | `${K}~`]?: ShapeOf<NonNullable<E[K]>> };

/** The kind most fields are. */
export const TEXT = "string";

/** Lists that aren't looked into further. */
export const WORDS: [typeof TEXT] = [TEXT];
export const THINGS: ["object"] = ["object"];

/** The texts something can go without. */
export const texts = <const K extends string>(...names: K[]) => Object.fromEntries(names.map((n) => [n + "?", TEXT])) as { [N in K as `${N}?`]: typeof TEXT };

export type Fields = Record<string, unknown>;

export const isObject = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);

export function fits(v: unknown, shape: Shape): boolean {
    if (typeof shape === "function") return shape(v);
    if (typeof shape === "string") return shape === "object" ? isObject(v) : shape === "array" ? Array.isArray(v) : typeof v === shape;
    if (Array.isArray(shape)) return Array.isArray(v) && v.every((x) => fits(x, shape[0]));
    return isObject(v) && Object.entries(shape).every(([name, s]) => {
        const field = /[?~]$/.test(name) ? name.slice(0, -1) : name;
        const had = v[field];
        return !s || (name !== field && (had === undefined || (had === null && name.endsWith("?")))) || fits(had, s);
    });
}

/** What's asked of one that's known here (`known`, by name). One that isn't (a newer version's) goes on: nothing acts on it. */
export function whole(e: Fields, name: unknown, known: Record<string, Shape>): boolean {
    return typeof name === "string" && (!Object.hasOwn(known, name) || fits(e, known[name]!));
}

/** The same fields where they needn't all be there: `how`, "?" or "~". */
export const some = (fields: Record<string, Shape>, how: "?" | "~"): Record<string, Shape> => Object.fromEntries(Object.entries(fields).map(([k, s]) => [k.endsWith("?") ? k : k + how, s]));
