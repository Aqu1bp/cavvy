// A prompt in the stash is the prompt itself, including attachments or editor
// history. Two prompts can look alike. A menu can outlive their positions.
const keys = new WeakMap<object, number>();
let next = 0;

export function stashKey(item: object): number {
    let key = keys.get(item);
    if (!key) keys.set(item, (key = ++next));
    return key;
}

export function stashIndex(list: readonly object[], key: number): number {
    return key ? list.findIndex((item) => keys.get(item) === key) : -1;
}

/** Restore or discard just this entry. An occupied box goes on top, even
 * when the choice was further down. A vanished choice leaves both alone. */
export function takeStashed<T extends object>(list: readonly T[], at: number, current?: T) {
    const item = list[at];
    if (!item) return undefined;
    const rest = list.slice();
    rest.splice(at, 1);
    if (current) rest.unshift(current);
    return { item, rest };
}
