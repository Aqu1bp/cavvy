import { expect, test } from "bun:test";
import { SpeechWindows } from "../gui/src/lib/speech-windows";

const second = 16_000;

function split(audio: Float32Array, stride: number) {
    const blocks: Buffer[] = [];
    const stream = new SpeechWindows((data) => blocks.push(Buffer.from(data)));
    for (let i = 0; i < audio.length; i += stride) stream.add(audio.subarray(i, i + stride));
    stream.finish();
    stream.finish();
    return { lengths: blocks.map((b) => b.length / 2), bytes: Buffer.concat(blocks) };
}

test("live dictation emits a short first window followed by bounded windows, including the last sample", () => {
    const audio = new Float32Array(23 * second + 1).fill(0.5);
    audio[audio.length - 1] = -0.25;
    const { lengths, bytes } = split(audio, 128);
    expect(lengths).toEqual([5 * second, 9 * second, 9 * second, 1]);
    expect(bytes.length).toBe(2 * audio.length);
    expect(bytes.readInt16LE(0)).toBe(16_384);
    expect(bytes.readInt16LE(bytes.length - 2)).toBe(-8_192);
});

test("a pause ends a window after at least a second, without dropping quiet speech", () => {
    const audio = new Float32Array(second * 3).fill(0.25);
    audio.fill(1 / 2 ** 14, second, second + 8_000);
    const { lengths, bytes } = split(audio, 777);
    expect(lengths).toEqual([second + 21 * 320, 2 * second - 21 * 320]);
    expect(bytes.readInt16LE(2 * (second + 7_999))).toBe(2);
    expect(bytes.readInt16LE(2 * (second + 8_000))).toBe(8_192);
});

test("live cuts at a quiet frame keep the overlap exactly once regardless of input block boundaries", () => {
    const audio = new Float32Array(31 * second + 181);
    for (let i = 0; i < audio.length; i++) audio[i] = ((i % 1000) - 500) / 512;
    audio.fill(0, 4 * second, 4 * second + 320);
    const large = split(audio, audio.length);
    const small = split(audio, 128);
    expect(large.lengths[0]).toBe(4 * second + 320);
    expect(small.lengths).toEqual(large.lengths);
    const full = Buffer.alloc(audio.length * 2);
    for (let i = 0; i < audio.length; i++) full.writeInt16LE(Math.round(audio[i]! * 32768), 2 * i);
    expect(large.bytes.equals(full)).toBe(true);
    expect(small.bytes.equals(full)).toBe(true);
});

test("empty input stays empty and PCM saturates at both ends", () => {
    expect(split(new Float32Array(), 1).lengths).toEqual([]);
    const audio = new Float32Array([-2, -1, 0, 0.5, 1, 2]);
    expect(split(audio, 1).bytes.toString("hex")).toBe("0080008000000040ff7fff7f");
});
