import { expect, test } from "bun:test";
import { SpeechOutput, frameAudio } from "../src/agent/speech-runner";
import { speechOptions, type SpeechPart } from "../src/transcript/speech";

test("only the chosen model's language codes and flags cross into a command", () => {
    const input = { language: "auto", compact: true, quiet: false };
    expect(speechOptions({ ...input, file: "other.wav", args: ["--model"] })).toEqual(input);
    for (const language of ["../model", "--cpu", "en --model", "", "wo", "EN", true, 12, null]) {
        expect(speechOptions({ ...input, language })).toBeUndefined();
    }
    expect(speechOptions({ ...input, quiet: "yes" })).toBeUndefined();
    expect(speechOptions({ ...input, language: "wo", compact: false })?.language).toBe("wo");
});

test("streamed audio is mono with exact frame boundaries", () => {
    expect(Array.from(frameAudio(new Uint8Array([1, 2, 3, 4]))!)).toEqual([2, 0, 0, 0, 1, 2, 3, 4]);
    expect(frameAudio(new Uint8Array(800_000))?.readUInt32LE()).toBe(400_000);
    for (const n of [0, 3, 800_002]) expect(frameAudio(new Uint8Array(n))).toBeUndefined();
});

test("a transcript can span reads and contains no picked path or diagnostic fields", () => {
    const stream = new SpeechOutput();
    const parts: SpeechPart[] = [];
    for (const data of ['{"event":"seg', 'ment","text":"家","language":"zh","file":"a.wav"}\n{"event":"done",', '"segments":1}\n']) {
        stream.push(data, (part) => parts.push(part));
    }
    expect(parts).toEqual([{ text: "家", language: "zh" }]);
    expect(stream.result()).toBe("ok");
    expect(() => stream.push('{"event":"done","segments":1}\n', () => {})).toThrow();
});

test("early termination, omissions and silence are different results", () => {
    const stream = new SpeechOutput();
    const ignore = () => {};
    expect(stream.result()).toBe("failed");
    stream.push('{"event":"done","segments":0,"omitted":1}\n', ignore);
    expect(stream.result()).toBe("incomplete");
    const silence = new SpeechOutput();
    silence.push('{"event":"done","segments":0}\n', ignore);
    expect(silence.result()).toBe("ok");
    for (const packet of ["bad", '{"event":"segment"}', '{"event":"done","segments":1}']) {
        expect(() => new SpeechOutput().push(packet + "\n", ignore)).toThrow();
    }
});

test("a review may consume earlier live previews once and never inflates the segment count", () => {
    const segment = '{"event":"segment","language":"en","text":"New"}\n';
    const review = '{"event":"review","language":"en","text":"New York","replaces":2}\n';
    const input = segment + segment.replace("New", "York");
    const parts: SpeechPart[] = [];
    const stream = new SpeechOutput();
    stream.push(input + review + '{"event":"done","segments":2}\n', (v) => parts.push(v));
    expect(stream.result()).toBe("ok");
    expect(parts[2]).toEqual({ language: "en", text: "New York", replaces: 2 });
    for (const bad of [review, segment + review, input + review + review, input + review + segment + review,
        input + review.replace(":2", ":0"), input + review.replace(":2", ":1.5"),
        segment.repeat(33) + review.replace(":2", ":33"), input + review.replace("New York", " ")]) {
        expect(() => new SpeechOutput().push(bad, () => {})).toThrow();
    }
});
