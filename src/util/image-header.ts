// Read just the header. Screenshots, the terminal, the viewer and providers
// can use the same dimensions without a native decoder or a copy of the file.

/** An image's media type from its first bytes (PNG, JPEG, GIF or WebP), whatever its name says. */
export function sniffImage(b: Uint8Array): string | undefined {
    const at = (i: number, ...bytes: number[]) => bytes.every((x, j) => b[i + j] === x);
    if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
    if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
    if (at(0, 0x47, 0x49, 0x46, 0x38) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "image/gif";
    if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
    return undefined;
}

/** Pixel size from the header of a PNG, GIF, JPEG or WebP; undefined when unknown. */
export function imageSize(b: Uint8Array): { width: number; height: number } | undefined {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const type = sniffImage(b);
    const ascii = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
    if (type === "image/png") return b.length >= 24 && ascii(12, 4) === "IHDR" ? { width: dv.getUint32(16), height: dv.getUint32(20) } : undefined;
    if (type === "image/gif") return b.length >= 10 ? { width: dv.getUint16(6, true), height: dv.getUint16(8, true) } : undefined;
    if (type === "image/webp") {
        const chunk = ascii(12, 4);
        if (chunk === "VP8X" && b.length >= 30) return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
        if (chunk === "VP8L" && b.length >= 25 && b[20] === 0x2f) {
            const bits = dv.getUint32(21, true);
            return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
        }
        // a key frame's start code, then 14-bit sizes
        if (chunk === "VP8 " && b.length >= 30 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
        return undefined;
    }
    if (type === "image/jpeg") {
        let i = 2;
        while (i + 1 < b.length) {
            if (b[i] !== 0xff) return undefined;
            const m = b[i + 1]!;
            // fill bytes, and markers without a length
            if (m === 0xff) {
                i++;
                continue;
            }
            if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) {
                i += 2;
                continue;
            }
            if (m === 0xd9 || m === 0xda || i + 4 > b.length) return undefined;
            if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return i + 9 <= b.length ? { height: dv.getUint16(i + 5), width: dv.getUint16(i + 7) } : undefined;
            i += 2 + dv.getUint16(i + 2);
        }
    }
    return undefined;
}
