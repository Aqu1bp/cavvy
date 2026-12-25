import { describe, expect, test } from "bun:test";
import { BrowserSession } from "../src/browser/session";
import { decodeBrowserFrame, decodeSimulatorFrame, encodeBrowserFrame, encodeSimulatorFrame } from "../src/server/browser-wire";

const header = { sessionId: "session", frameId: "frame", tab: 2, width: 900, height: 600 };
describe("browser binary transport", () => {
    test("carries raw encoded bytes and CSS coordinates without base64", () => {
        const image = Uint8Array.of(255, 216, 255, 0, 128, 15);
        const packet = encodeBrowserFrame(header, image);
        const frame = decodeBrowserFrame(packet.buffer)!;
        expect(frame).toEqual({ ...header, data: image });
        // Decoding retains a view of the packet rather than copying a whole image.
        expect(frame.data.buffer).toBe(packet.buffer);
    });
    test("a simulator's picture comes back whole, and neither kind is taken for the other, or a video's frame for a picture", () => {
        const { tab: _, ...screen } = header;
        const image = Uint8Array.of(255, 216, 255);
        const picture = encodeSimulatorFrame(screen, image);
        expect(decodeSimulatorFrame(picture.buffer)).toEqual({ ...screen, data: image });
        expect(decodeBrowserFrame(picture.buffer)).toBeUndefined();
        expect(decodeSimulatorFrame(encodeBrowserFrame(header, image).buffer)).toBeUndefined();
        const video = encodeSimulatorFrame({ ...screen, video: { key: true, sets: ["AA=="] } }, image);
        expect([decodeSimulatorFrame(video.buffer), decodeBrowserFrame(video.buffer)]).toEqual([undefined, undefined]);
    });
    test("rejects truncated headers, absent images and invalid coordinate metadata", () => {
        expect(decodeBrowserFrame(new ArrayBuffer(3))).toBeUndefined();
        const tooLarge = new Uint8Array(8);
        new DataView(tooLarge.buffer).setUint32(0, 1_000_000);
        expect(decodeBrowserFrame(tooLarge.buffer)).toBeUndefined();
        expect(decodeBrowserFrame(encodeBrowserFrame(header, new Uint8Array()).buffer)).toBeUndefined();
        expect(decodeBrowserFrame(encodeBrowserFrame({ ...header, width: NaN }, Uint8Array.of(1)).buffer)).toBeUndefined();
    });
});

test("a page watched from two places has the latest one's size, and the other's again once that one leaves", () => {
    const session = new BrowserSession({ root: process.cwd(), settings: () => ({}) });
    const mac = {}, phone = {}, size = () => [session.viewport().width, session.viewport().height];
    const own = size();
    session.watch(mac, () => undefined, { width: 700, height: 800, scale: 2 });
    session.watch(phone, () => undefined, { width: 402, height: 656, scale: 3 });
    expect(size()).toEqual([402, 656]);
    session.unwatch(phone);
    expect(size()).toEqual([700, 800]);
    session.unwatch(mac);
    expect(size()).toEqual(own);
});
