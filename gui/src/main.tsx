// First: other modules read their saved state as they load (legacy-storage.ts).
import "./lib/legacy-storage";
// Second: what fails from here on is kept (lib/problems.ts).
import "./lib/problems-watch";
import { render } from "solid-js/web";
import "./styles/fonts.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/kit.css";
import "./styles/shell.css";
import "./styles/sidebar.css";
import "./styles/header.css";
import "./styles/stage.css";
import "./styles/panel.css";
import "./styles/browser.css";
import "./styles/agent-view.css";
import "./styles/home.css";
import "./styles/toasts.css";
import "./styles/settings.css";
import "./styles/project-scripts.css";
import "./styles/usage.css";
import "./styles/runs.css";
import "./styles/transcript.css";
import "./styles/composer.css";
import "./styles/overlays.css";
// After overlays.css: its lists open in popovers, and their own padding and width are the design's.
import "./styles/composer-trays.css";
import "./styles/markdown.css";
import "./styles/remix-conversation.css";
import "./styles/theme.css";
import "./state/prefs";
import { start } from "./state/app";
import { alignAnimations } from "./lib/stream-clock";
import { restCaret } from "./lib/caret";
import { gateLoops } from "./lib/loops";
import { RenderBoundary } from "./components/ui/ErrorBoundary";
import { Tooltips } from "./components/ui/Tooltip";
import { App } from "./App";

alignAnimations();
gateLoops();
restCaret();
start();
render(() => <RenderBoundary app><Tooltips /><App /></RenderBoundary>, document.getElementById("root")!);
