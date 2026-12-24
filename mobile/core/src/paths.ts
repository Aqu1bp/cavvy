// A path as it's shown: from ~ in a user's folder. The machines' own home folders aren't told to a window that isn't
// on them, so it goes by where macOS and Linux keep them.

export const short = (path: string) => path.replace(/^(?:\/Users\/[^/]+|\/home\/[^/]+|\/root)(?=\/|$)/, "~").replace(/^\/private(?=\/tmp|\/var)/, "");
/** The user's folder a path is in, by the same. */
export const homeIn = (path: string | undefined) => /^(?:\/Users\/[^/]+|\/home\/[^/]+|\/root)(?=\/|$)/.exec(path ?? "")?.[0];
