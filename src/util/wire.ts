type KeysOf<T> = T extends unknown ? keyof T : never;

/**
 * An object as it comes off the wire: its type's names, with nothing known of what's under them. Whoever sends one
 * (a window, an older one, another program with the token) sends what it likes, so what takes it checks each value
 * before using it, and the compiler says where it didn't. A checked `P` can be passed for one.
 */
export type Wire<P> = { readonly [K in KeysOf<P>]?: unknown };
