import "../styles/panel-picker.css";
import { FileDiff, Folder, Globe, Terminal } from "lucide-solid";
import { reportError } from "../state/app";
import { togglePanel } from "../state/actions";
import { shortcutHint } from "../state/keybindings";
import { setTerminalOpen } from "../state/ui";

/** Files opens the session's finder. The terminal has its own dock below the conversation. */
export default function PanelPicker(p: { show: (id: "browser" | "changes") => void }) {
    const files = () => import("./ReviewPane").then((m) => m.openFinder("files")).catch(reportError);
    const terminal = () => {
        togglePanel();
        setTerminalOpen(true);
    };
    return (
        <div class="panel-choices insp-body" role="group" aria-label="Open a tab">
            <button onClick={() => p.show("changes")}>
                <FileDiff size={15} /> Changes <kbd>{shortcutHint("app:toggleReview")}</kbd>
            </button>
            <button onClick={() => p.show("browser")}>
                <Globe size={15} /> Browser
            </button>
            <button onClick={files}>
                <Folder size={15} /> Files <kbd>{shortcutHint("app:goToFile")}</kbd>
            </button>
            <button onClick={terminal}>
                <Terminal size={15} /> Terminal <kbd>{shortcutHint("app:toggleTerminal")}</kbd>
            </button>
        </div>
    );
}
