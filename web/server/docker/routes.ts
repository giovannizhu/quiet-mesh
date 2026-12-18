// The Docker deployment's routing (ADR-0003): the root middleware Cloudflare Pages runs
// first, then the server route list Pages routes by file name (server/routes.ts).
import { onRequest as middleware } from "../../functions/_middleware";
import { matchRoute, type PagesHandler } from "../routes";

export type { PagesHandler };
export { matchRoute };

export const DOCKER_MIDDLEWARE: PagesHandler = middleware;
