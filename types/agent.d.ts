// Types for `@johnhenry/dialback/agent`.
import type { Agent as AgentClass, LOG_LEVELS as LogLevels } from "./types.d.ts";

export { Agent } from "./types.js";
export type {
  AgentOptions,
  AgentHandler,
  AgentRequestContext,
  Connection,
} from "./types.d.ts";
export declare const LOG_LEVELS: LogLevels;
/**
 * Returns `new Response(null, { websocket: true })`, an empty 200 response.
 * It does not upgrade anything.
 */
export declare function upgradeWebSocket(req: Request): Response;
declare const _default: typeof AgentClass;
export default _default;
