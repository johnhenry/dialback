// Types for `@johnhenry/dialback/server`.
import type { Server as ServerClass, LOG_LEVELS as LogLevels } from "./types.d.ts";

export { Server } from "./types.js";
export type { ServerOptions, ServerStrategy, Connection } from "./types.d.ts";
export declare const LOG_LEVELS: LogLevels;
declare const _default: typeof ServerClass;
export default _default;
