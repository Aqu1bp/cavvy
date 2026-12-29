// The browser writes the display scale into a screenshot name. The transcript reads it before loading the image.

/** `@2x` (or `@1.5x`) when an image `pixels` wide shows a page `css` wide; nothing at 1×, or when either isn't known. */
export function densitySuffix(pixels: number | undefined, css: number): string {
    if (!pixels || !(css > 0)) return "";
    const scale = Math.round((pixels / css) * 100) / 100;
    return scale > 1.05 ? `@${scale}x` : "";
}

/** The pixels per CSS pixel a file's name says it has (`shot@2x.png`, as Cavvy's screenshots of a Retina page are named); 1 if none. */
export function pathScale(path: string): number {
    const m = path.match(/@(\d+(?:\.\d+)?)x\.[a-z]+$/i);
    const scale = m ? Number(m[1]) : 1;
    return scale >= 1 && scale <= 4 ? scale : 1;
}
