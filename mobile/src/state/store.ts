// A small observable value and a hook that re-renders only when the selected
// part changes (useSyncExternalStore). Updates are immutable: a changed object
// is a new object, so memoized rows skip what didn't change.

import { useCallback, useRef, useSyncExternalStore } from "react";

export class Store<T> {
    private listeners = new Set<() => void>();
    constructor(private value: T) {}

    get = (): T => this.value;

    set(next: T | ((prev: T) => T)) {
        const v = typeof next === "function" ? (next as (prev: T) => T)(this.value) : next;
        if (Object.is(v, this.value)) return;
        this.value = v;
        for (const l of [...this.listeners]) l();
    }

    subscribe = (fn: () => void): (() => void) => {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    };
}

/**
 * The part of a store a component shows. `select` may build a new value each time: `equal` decides whether it
 * changed, and an equal one keeps the previous value, so the component doesn't render again.
 */
export function useStore<T, S = T>(store: Store<T>, select: (v: T) => S = (v) => v as unknown as S, equal: (a: S, b: S) => boolean = Object.is): S {
    const sel = useRef(select);
    const eq = useRef(equal);
    sel.current = select;
    eq.current = equal;
    const last = useRef<S | undefined>(undefined);
    const has = useRef(false);
    const get = useCallback(() => {
        const s = sel.current(store.get());
        if (has.current && eq.current(last.current as S, s)) return last.current as S;
        has.current = true;
        last.current = s;
        return s;
    }, [store]);
    return useSyncExternalStore(store.subscribe, get, get);
}

export const shallowArray = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

export const shallowObject = <T extends object>(a: T, b: T) => {
    const ka = Object.keys(a) as (keyof T)[];
    return ka.length === Object.keys(b).length && ka.every((k) => Object.is(a[k], b[k]));
};
