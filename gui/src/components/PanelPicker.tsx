import "../styles/panel-picker.css";
import { FileDiff, Folder, GalleryVerticalEnd, Globe, SquareTerminal } from "lucide-solid";
import { shortcutHint } from "../state/keybindings";

export default function PanelPicker(p: { show: (id: "files" | "browser" | "changes" | "tasks" | "terminal") => void }) {
    return (
        <div class="panel-choices insp-body" role="group" aria-label="Open a tab">
            <button onClick={() => p.show("changes")}>
                <FileDiff size={15} /> Changes <kbd>{shortcutHint("app:toggleReview")}</kbd>
            </button>
            <button onClick={() => p.show("browser")}>
                <Globe size={15} /> Browser
            </button>
            <button onClick={() => p.show("files")}>
                <Folder size={15} /> Files
            </button>
            <button onClick={() => p.show("tasks")}>
                <GalleryVerticalEnd size={15} /> Background tasks
            </button>
            <button onClick={() => p.show("terminal")}>
                <SquareTerminal size={15} /> Terminal <kbd>{shortcutHint("app:toggleTerminal")}</kbd>
            </button>
        </div>
    );
}
