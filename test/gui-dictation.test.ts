import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { all, component, node, renderer, text, type Node } from "./helpers/gui-render";
import * as solid from "../gui/node_modules/solid-js/dist/solid.js";
import * as speech from "../src/transcript/speech";
import * as dictation from "../src/transcript/dictation";

const source = readFileSync(new URL("../gui/src/components/Dictation.tsx", import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace("export default function", "function");
const icon = () => node("icon");

test("the editor waits for the input method to commit before applying speech and its final revision", async () => {
    let dialog!: { children: Node; footer: Node };
    const Dictation = component(source, "Dictation", {
        ...speech, ...dictation, document: { activeElement: null },
        Dialog: (p: typeof dialog) => { dialog = p; return node("dialog"); },
        AudioLines: icon, BookOpen: icon, FolderOpen: icon, Mic: icon, Settings2: icon,
        ShieldCheck: icon, Square: icon, X: icon,
    });
    const root = node("root");
    let send!: (message: speech.SpeechEvent) => void;
    let id = "", inserted = "";
    const bridge = {
        async info() { return { installed: true, rules: [], access: { remote: false, shared: false, shortcut: false } }; },
        listen(f: typeof send) { send = f; return () => {}; },
        async start(job: string) { id = job; return "started" as const; },
        cancel() {},
    } satisfies Partial<speech.SpeechBridge>;
    const dispose = solid.createRoot((end: () => void) => {
        Dictation({
            speech: bridge, selection: { text: "Note", start: 4, end: 4 },
            insert(result: { text: string }) { inserted = result.text; return true; },
        });
        return end;
    });
    // Read the controls once the bridge has reported the installed model.
    await Promise.resolve();
    const unmount = renderer.render(() => [dialog.children, dialog.footer], root);
    try {
        const field = all(root).find(n => n.tag === "textarea")!.props;
        const file = all(root).find(n => n.props.type === "file")!;
        file.props.onChange({ currentTarget: { files: [{}] } });
        await Promise.resolve();
        expect(id).toBeTruthy();
        const part = (value: string, replaces?: number) => send({ id, kind: "part", part: { text: value, language: "ja", replaces } });
        part("旅行先は");
        field.onCompositionStart();
        field.onInput({ currentTarget: { value: "旅行先はとうきょう" } });
        part("駅", 1); // stale revision of the phrase the user just edited
        part("と");
        part("大阪");
        part("と大阪です。", 2);
        send({ id, kind: "done", omitted: false });

        field.onCompositionEnd({ currentTarget: { value: "旅行先は東京" } });

        expect(inserted).toBe("");
        all(root).find(n => n.tag === "button" && text(n) === "Insert")!.props.onClick();
        expect(inserted).toBe("Note 旅行先は東京と大阪です。");
    } finally { unmount(); dispose(); }
});
