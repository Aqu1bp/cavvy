// Every method the server answers, by name: a method of the protocol without a handler doesn't compile.

import { accounts } from "./accounts";
import { app } from "./app";
import { devices } from "./devices";
import { files } from "./files";
import { git } from "./git";
import { github } from "./github";
import { lending } from "./lending";
import { mcp } from "./mcp";
import { phones } from "./phones";
import { projects } from "./projects";
import { servers } from "./servers";
import { sessionHistory } from "./session-history";
import { sessionList } from "./session-list";
import { sessionTurn } from "./session-turn";
import { suggestions } from "./suggestions";
import { terminals } from "./terminals";
import { usage } from "./usage";
import type { HandlersFor } from "./handler";
import type { Method } from "../protocol";

export const handlers: HandlersFor<Method> = {
    ...accounts,
    ...app,
    ...devices,
    ...files,
    ...git,
    ...github,
    ...lending,
    ...mcp,
    ...phones,
    ...projects,
    ...servers,
    ...sessionHistory,
    ...sessionList,
    ...sessionTurn,
    ...suggestions,
    ...terminals,
    ...usage,
};
