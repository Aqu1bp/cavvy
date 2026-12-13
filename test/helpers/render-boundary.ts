import { readFileSync } from "node:fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { component, node } from "./gui-render";
import { rawRenderText, renderDetails } from "../../gui/src/lib/render-error";

const problemSource = readFileSync(new URL("../../gui/src/components/ui/Problem.tsx", import.meta.url), "utf8").replace(/^import .*;\n/gm, "");
export const Problem = component(problemSource, "Problem", { CircleAlert: () => node("CircleAlert"), TriangleAlert: () => node("TriangleAlert") });

export function boundary(copyText = async (_text: string) => true, log = (_text: string) => {}) {
    const source = readFileSync(new URL("../../gui/src/components/ui/ErrorBoundary.tsx", import.meta.url), "utf8").replace(/^import .*;\n/gm, "");
    return component(source, "RenderBoundary", { Problem, SolidErrorBoundary: solid.ErrorBoundary, rawRenderText, renderDetails, copyText, reportProblem: (error: unknown) => log(renderDetails(error)) });
}
