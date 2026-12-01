// Which folder the folder panel's button opens (gui/src/lib/folder-pick.ts): the one the path field names, checked
// first when it isn't the one listed, so a typed path is never passed over for the folder shown under it. And what
// a click in its list does: a double-click opens the folder its first click went into.
import { expect, test } from "bun:test";
import { folderWanted, listClick } from "../gui/src/lib/folder-pick";

const at = (o: Partial<Parameters<typeof folderWanted>[0]> = {}) => folderWanted({ typed: "/Users/me", listed: "/Users/me", going: "/Users/me", loading: false, ...o });

test("the folder listed opens as it is", () => {
    expect(at()).toEqual({ path: "/Users/me", check: false });
    // Sent there as ~, listed under its full path.
    expect(at({ going: "~" })).toEqual({ path: "/Users/me", check: false });
});

test("a path typed and not gone to is the one meant, checked first", () => {
    expect(at({ typed: "/Users/me/app" })).toEqual({ path: "/Users/me/app", check: true });
    expect(at({ typed: "  ~/app " })).toEqual({ path: "~/app", check: true });
    expect(at({ typed: "/Users/me/" })).toEqual({ path: "/Users/me/", check: true });
    // Before anything is listed (the folder it started at is gone): what's typed, still.
    expect(at({ typed: "/tmp", listed: undefined, loading: false })).toEqual({ path: "/tmp", check: true });
});

test("a folder gone to whose listing hasn't come is the one meant, not the one still shown", () => {
    expect(at({ going: "/Users/me/app", loading: true })).toEqual({ path: "/Users/me/app", check: true });
    // Typed and Enter pressed: the field holds it already.
    expect(at({ typed: "/tmp/x", going: "/tmp/x", loading: true })).toEqual({ path: "/tmp/x", check: true });
});

test("nothing in the field names nothing", () => {
    expect(at({ typed: "" })).toBeUndefined();
    expect(at({ typed: "   " })).toBeUndefined();
    expect(at({ typed: "", listed: undefined, loading: true })).toBeUndefined();
});

test("one click on a row goes into its folder", () => {
    expect(listClick(undefined, { count: 1, row: "/a/b" })).toEqual({ entered: "/a/b", go: "/a/b" });
    // From the keyboard (Enter on a row): a click that counts none.
    expect(listClick(undefined, { count: 0, row: "/a/b" })).toEqual({ entered: "/a/b", go: "/a/b" });
});

test("a double-click opens the folder its first click went into, wherever the second lands", () => {
    const first = listClick(undefined, { count: 1, row: "/a/b" });
    // On "Loading…" or empty space,
    expect(listClick(first.entered, { count: 2 })).toEqual({ open: "/a/b" });
    // or on a row of the new listing: not that folder, one level too deep.
    expect(listClick(first.entered, { count: 2, row: "/a/b/c" })).toEqual({ open: "/a/b" });
});

test("a double-click on no row opens nothing, even after a row was gone into", () => {
    const row = listClick(undefined, { count: 1, row: "/a/b" });
    const space = listClick(row.entered, { count: 1 });
    expect(space).toEqual({});
    expect(listClick(space.entered, { count: 2 })).toEqual({});
});

test("two separate clicks go two levels in", () => {
    const first = listClick(undefined, { count: 1, row: "/a/b" });
    expect(listClick(first.entered, { count: 1, row: "/a/b/c" })).toEqual({ entered: "/a/b/c", go: "/a/b/c" });
});
