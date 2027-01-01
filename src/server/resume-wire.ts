// A position in a live session, offered by a remote window with its WebSocket upgrade.
// Only identifiers and a sequence number can go here. Never an arbitrary request.
const position = /^resume\.([\w-]{1,80})\.([\w-]{1,64})\.(\d{1,16})$/;

export function resumeProtocol(params: unknown): string | undefined {
    const p = params as { id?: unknown; since?: { epoch?: unknown; seq?: unknown } } | undefined;
    if (typeof p?.id !== "string" || typeof p.since?.epoch !== "string" || !Number.isSafeInteger(p.since.seq)) return;
    const value = `resume.${p.id}.${p.since.epoch}.${p.since.seq}`;
    return position.test(value) ? value : undefined;
}

export function resumePosition(protocol: string) {
    const m = position.exec(protocol);
    if (m && Number.isSafeInteger(Number(m[3]))) return { id: m[1]!, epoch: m[2]!, seq: Number(m[3]) };
}
