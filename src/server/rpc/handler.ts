// The shape of the server's request handlers (src/server/rpc/): one per method of the protocol, by area.

import type { Engine, EngineClient } from "../engine";
import type { Wire } from "../../util/wire";
import type { Method, Methods } from "../protocol";

/** A request's parameters, each to be checked (args.ts) before it's used. */
export type Params<M extends Method> = Wire<Methods[M]["params"]>;

/** Answers one method. What it throws reaches the window: an RpcError as it says, anything else as a fault. */
export type Handler<M extends Method> = (engine: Engine, client: EngineClient, params: Params<M>) => Promise<Methods[M]["result"]>;

export type HandlersFor<M extends Method> = { readonly [K in M]: Handler<K> };
