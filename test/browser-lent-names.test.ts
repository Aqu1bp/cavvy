// What the approval card says about a click on a page that's open on the user's Mac: the element's name, kept from
// the outline the Mac sent back, not its bare ref.
import { describe, expect, test } from "bun:test";
import { BrowserActTool, keepLentNames } from "../src/tools/browser-tools";

const outline = [
    'Tab [1] "Lend test" http://localhost:8000/ — loaded',
    '- heading "Lend test page" [e1]',
    '  - textbox "type here" [e2]',
    '  - button "Save \\"draft\\"" [e266] focused',
    "  - link [e7] -> /next",
].join("\n");

describe("lent browser names", () => {
    test("an outline's elements are kept by ref", () => {
        const names = keepLentNames(outline);
        expect(names.get("e1")).toBe('heading "Lend test page"');
        expect(names.get("e266")).toBe('button "Save \\"draft\\""');
        expect(names.get("e7")).toBe("link");
        expect(names.has("e3")).toBe(false);
    });

    test("a later outline renames a ref, and the oldest go past the cap", () => {
        const names = keepLentNames(outline);
        keepLentNames('- button "Send" [e266]', names);
        expect(names.get("e266")).toBe('button "Send"');
        const many = Array.from({ length: 2100 }, (_, i) => `- button "b${i}" [e${10_000 + i}]`).join("\n");
        keepLentNames(many, names);
        expect(names.size).toBe(2000);
        expect(names.has("e1")).toBe(false);
        expect(names.get("e12099")).toBe('button "b2099"');
    });

    test("the card names the element and the page on the Mac", async () => {
        const state = { lentBrowser: { active: true, lastUrl: "http://localhost:8000/", names: keepLentNames(outline) } };
        const preview = await BrowserActTool.preview!({ action: "click", ref: "e266" } as never, { state } as never);
        expect(preview?.summary).toContain('button "Save \\"draft\\""');
        expect(preview?.summary).not.toContain("e266");
        expect(preview?.body).toBe("http://localhost:8000/");
    });

    test("a ref the Mac never named is still said as it is", async () => {
        const state = { lentBrowser: { active: true, names: keepLentNames(outline) } };
        const preview = await BrowserActTool.preview!({ action: "click", ref: "e999" } as never, { state } as never);
        expect(preview?.summary).toContain("e999");
    });
});
