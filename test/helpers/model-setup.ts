import type { SessionModels } from "../../src/agent/session-model";
import type { Runtime } from "../../src/server/runtime";
import type { App } from "../../src/ui/app";

/** The model owner is private on both hosts. */
export function modelSetup(session: Runtime | App): SessionModels {
    return Reflect.get(session, "models");
}

/** Keep the real model setup pending while a prompt or a wake arrives. */
export function holdModelSetup(session: Runtime | App) {
    const gate = Promise.withResolvers<void>();
    const done = modelSetup(session).track(gate.promise);
    return () => {
        gate.resolve();
        return done;
    };
}
