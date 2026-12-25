// Binary pictures use their own authenticated socket, away from chat and tool traffic.
// One message = uint32 header byte length (big endian), UTF-8 JSON metadata, encoded image bytes.
export interface BrowserImageFrame {
    sessionId: string;
    frameId: string;
    tab: number;
    width: number;
    height: number;
    data: Uint8Array<ArrayBuffer>;
}
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MAX_HEADER = 4096;

export function encodeBrowserFrame(frame: Omit<BrowserImageFrame, "data">, data: Uint8Array): Uint8Array<ArrayBuffer> {
    const header = encoder.encode(JSON.stringify(frame));
    if (header.length > MAX_HEADER) throw new Error("Browser frame header is too large");
    const packet = new Uint8Array(4 + header.length + data.length);
    new DataView(packet.buffer).setUint32(0, header.length);
    packet.set(header, 4);
    packet.set(data, 4 + header.length);
    return packet;
}

/** A packet's header, with what every picture has, and its picture; undefined when it isn't one. */
function readFrame(packet: ArrayBuffer) {
    if (packet.byteLength < 5) return;
    const length = new DataView(packet).getUint32(0);
    if (length > MAX_HEADER || 4 + length >= packet.byteLength) return;
    try {
        const h = JSON.parse(decoder.decode(new Uint8Array(packet, 4, length)));
        const side = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 1 && (n as number) <= 16000;
        if (typeof h.sessionId !== "string" || typeof h.frameId !== "string" || !side(h.width) || !side(h.height)) return;
        return { h, frame: { sessionId: h.sessionId as string, frameId: h.frameId as string, width: h.width as number, height: h.height as number, data: new Uint8Array(packet, 4 + length) } };
    } catch {
        return;
    }
}

export function decodeBrowserFrame(packet: ArrayBuffer): BrowserImageFrame | undefined {
    const got = readFrame(packet);
    return got && Number.isSafeInteger(got.h.tab) && got.h.tab >= 0 ? { ...got.frame, tab: got.h.tab } : undefined;
}

/** A picture of a session's simulator screen, on the same socket: told apart from a browser frame by its header's `simulator`. */
export interface SimulatorImageFrame {
    sessionId: string;
    frameId: string;
    width: number;
    height: number;
    /** One of a video's (protocol.ts simulator.frame), for a window that asked for it. */
    video?: { key: boolean; sets?: string[] };
    data: Uint8Array<ArrayBuffer>;
}

export function encodeSimulatorFrame(frame: Omit<SimulatorImageFrame, "data">, data: Uint8Array): Uint8Array<ArrayBuffer> {
    return encodeBrowserFrame({ ...frame, tab: -1, simulator: true } as Omit<BrowserImageFrame, "data">, data);
}

/** A simulator picture, or undefined when the packet isn't one. A video's frame isn't: only who asked for a video gets those (the phone, which reads them itself). */
export function decodeSimulatorFrame(packet: ArrayBuffer): Omit<SimulatorImageFrame, "video"> | undefined {
    const got = readFrame(packet);
    return got?.h.simulator === true && !got.h.video ? got.frame : undefined;
}
