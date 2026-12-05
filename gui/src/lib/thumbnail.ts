// Thumbnails for attached images, made in a worker (lib/thumbnail-worker.ts).
// A screenshot is ~6 million pixels; shown as a 44 px chip or a 96 px tile it
// cost a full-size decode on the UI thread and ~24 MB of decoded pixels for
// as long as it was on screen. A thumbnail is a ~240×180 PNG data: URL: no
// object URL to revoke, and it's gone when the attachment is.

/** Where a worker can decode and draw images (the desktop app's WebKit and current browsers; not Bun). */
export const canThumbnail = () => typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined" && typeof createImageBitmap !== "undefined";

/** An image this small (its bytes) is shown as it is: decoding it costs nothing worth a worker. */
const SMALL_BYTES = 16 * 1024;

/**
 * A thumbnail of an image, as a data: URL. Undefined when the image is small
 * enough to show as it is, or can't be made here: show the image itself then.
 * The worker's code loads with the first image that needs it.
 */
export function thumbnail(image: { blob: Blob; mediaType: string } | { data: string; mediaType: string }): Promise<string | undefined> {
    if (!canThumbnail() || ("blob" in image ? image.blob.size : (image.data.length * 3) / 4) < SMALL_BYTES) return Promise.resolve(undefined);
    return import("./thumbnail-pool").then((m) => m.thumbnail(image), () => undefined);
}
