const dialogs = new WeakMap<object, object>();

/** What stands for a window's open Rewind dialog (Runtime.setDrafting): it holds off an idle compaction apart from the window's message box. */
export function dialogOf(client: object): object {
    let d = dialogs.get(client);
    if (!d) dialogs.set(client, (d = {}));
    return d;
}
