// Make the file used by the iOS model picker, without copying any recordings or application state.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { resolve } from "node:path";

export async function compactSpeech(model: string, detector: string, destination: string) {
    const output = await open(destination, "wx", 0o600);
    try {
        for (const [file, size, digests] of [
            [model, 574041195, [
                "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
                "1e2a5222e36c5651c77103ddd3daddc318312252ace4d3ccba8a8872ba1e017e",
            ]],
            [detector, 885098, ["2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987"]],
        ] as const) {
            const h = createHash("sha256");
            let bytes = 0;
            for await (const chunk of createReadStream(file)) {
                bytes += chunk.length;
                if (bytes > size) throw new Error("Unexpected speech model size");
                h.update(chunk);
                await output.writeFile(chunk);
            }
            const hash = h.digest("hex");
            if (bytes !== size || !digests.some((d) => d === hash)) throw new Error("Unrecognized speech model");
        }
        await output.close();
    } catch (error) {
        await output.close().catch(() => undefined);
        await unlink(destination);
        throw error;
    }
}

if (import.meta.main) {
    const [, , model, detector, output] = process.argv;
    if (!model || !detector || !output?.endsWith(".cavvyspeech") || process.argv.length !== 5) {
        throw new Error("Usage: bun scripts/compact-speech.ts <model.bin> <silero.bin> <new-file.cavvyspeech>");
    }
    await compactSpeech(resolve(model), resolve(detector), resolve(output));
}
