// A remote window offers a position in a live session, or asks for its
// first desktop page. No content or arbitrary requests go in the upgrade.
export const OPEN_TURNS = 100;
export const OPEN_BYTES = 64 * 1024;
const position = /^resume\.([\w-]{1,80})\.(?:([\w-]{1,64})\.(\d{1,16})|([01]))$/;

export function resumeProtocol(params: unknown): string | undefined {
    const p = params as { id?: unknown; since?: { epoch?: unknown; seq?: unknown }; last?: unknown; budget?: unknown; historyCounts?: unknown; fold?: unknown } | undefined;
    if (typeof p?.id !== "string") return;
    let tail: string;
    if (p.since) {
        if (typeof p.since.epoch !== "string" || !Number.isSafeInteger(p.since.seq)) return;
        tail = `${p.since.epoch}.${p.since.seq}`;
    } else {
        if (p.last !== OPEN_TURNS || p.budget !== OPEN_BYTES || p.historyCounts !== true || typeof p.fold !== "boolean") return;
        tail = p.fold ? "1" : "0";
    }
    const value = `resume.${p.id}.${tail}`;
    return position.exec(value)?.[1] === p.id ? value : undefined;
}

export type ResumePosition = { id: string; epoch: string; seq: number } | { id: string; fold: boolean };

export function resumePosition(protocol: string): ResumePosition | undefined {
    const m = position.exec(protocol);
    if (!m) return;
    if (m[4] !== undefined) return { id: m[1]!, fold: m[4] === "1" };
    if (Number.isSafeInteger(Number(m[3]))) return { id: m[1]!, epoch: m[2]!, seq: Number(m[3]) };
}
