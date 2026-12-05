// The page's single keys (docs/pull-requests.md, "Keys"): what J, K and V do is the tab's on screen to say, and ⌘F a
// check's log's. Each sets its own while it's mounted; the page's key handler (GitHubPage.tsx) calls them.

export const pageKeys: {
    /** Next file (Files), next stop (Guide). */
    j?: () => void;
    k?: () => void;
    /** Mark the file viewed and go to the next one not viewed. */
    v?: () => void;
    /** Find in what's on screen (a check's log): true when it took the key. */
    find?: () => boolean;
    /** Search the list. */
    search?: () => void;
    /** Read what's on screen again from GitHub: the one open, else the list. */
    r?: () => void;
    /** Read the list again, whatever is open beside it. */
    list?: () => void;
    /** Read again what Open pull request… lists. */
    pick?: () => void;
    /** A pull request's tab, by its number (1 to 4). */
    tab?: (n: number) => void;
} = {};
