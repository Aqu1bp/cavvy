import type { Correction } from "./dictation";

// Codes accepted by the pinned local models. The app displays localized names.
export const compactLanguages = "en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su yue".split(" ");
export const accuracyLanguages = [...compactLanguages, ..."ast ceb ckb ff ga ig kam kea ky lg luo nso ny om or umb wo xh zu".split(" ")];

export interface SpeechOptions {
    language: string;
    compact: boolean;
    quiet: boolean;
}

export function speechOptions(raw: unknown): SpeechOptions | undefined {
    if (!raw || typeof raw !== "object") return;
    const { language, compact, quiet } = raw as Partial<SpeechOptions>;
    if (typeof compact !== "boolean" || typeof quiet !== "boolean" || typeof language !== "string") return;
    if (language !== "auto" && !(compact ? compactLanguages : accuracyLanguages).includes(language)) return;
    return { language, compact, quiet };
}

export interface SpeechPart {
    text: string;
    language: string;
    /** Re-read of this many preceding live previews. */
    replaces?: number;
}

export type SpeechAccess = { shared: boolean; remote: boolean; shortcut: boolean };
export type SpeechEvent =
    | { kind: "access"; access: SpeechAccess }
    | { id: string; kind: "part"; part: SpeechPart }
    | { id: string; kind: "done"; omitted: boolean }
    | { id: string; kind: "failed" };

export type SpeechStart = "started" | "cancelled" | "missing" | "inactive" | "failed";

/** A file must come from a native picker or an explicit file drop. */
export interface SpeechBridge {
    info(): Promise<{ installed: boolean; rules: Correction[]; access: SpeechAccess }>;
    configure(key: "shared" | "shortcut", on: boolean): Promise<SpeechAccess>;
    onShortcut(fn: () => void): () => void;
    choose(id: string, folder?: File): Promise<SpeechStart>;
    save(rules: Correction[]): Promise<boolean>;
    start(id: string, input: "microphone" | File, options: SpeechOptions): Promise<SpeechStart>;
    write(id: string, data: Uint8Array): Promise<boolean>;
    finish(id: string): void;
    cancel(id: string): void;
    listen(receive: (message: SpeechEvent) => void): () => void;
}
