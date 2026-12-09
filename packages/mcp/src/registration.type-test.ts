import type { AppsScriptContext, AppsScriptMiddleware, AppsScriptPostRequest } from "@gasboost/app";
import { McpServer, mcpToolDefine } from "./index.js";

type Principal = { userId: string };
type OuterState = { principal: Principal };
type WithRecord = OuterState & { recordId: string };
type WithPermission = WithRecord & { allowed: boolean };

declare const loadRecord: AppsScriptMiddleware<OuterState, WithRecord>;
declare const checkPermission: AppsScriptMiddleware<WithRecord, WithPermission>;
declare const request: AppsScriptPostRequest;
declare const authenticated: AppsScriptContext<OuterState, OuterState>;
declare const unauthenticated: AppsScriptContext;
declare const optionalPrincipal: AppsScriptContext<OuterState, {}>;

const server = new McpServer<OuterState>({ name: "test", version: "1" });
server.handle(request, authenticated);
// @ts-expect-error The server requires a guaranteed principal.
server.handle(request, unauthenticated);
// @ts-expect-error Recording a type in State does not guarantee its presence.
server.handle(request, optionalPrincipal);

server.tool("one", {
  description: "one",
  middlewares: [loadRecord, checkPermission],
  handler: (input: { id: string }, context) => {
    const id: string = context.state.get("recordId");
    const allowed: boolean = context.state.get("allowed");
    return { id: input.id, record: id, allowed };
  },
});

server.tool("two", {
  description: "two",
  handler: (_input, context) => {
    const user: Principal = context.state.get("principal");
    // @ts-expect-error State from one tool is unavailable to another.
    context.state.get("recordId");
    return user;
  },
});

// @ts-expect-error Record state is required before checking permissions.
server.tool("bad-order", {
  description: "bad",
  middlewares: [checkPermission, loadRecord],
  handler: () => undefined,
});
// @ts-expect-error async handlers cannot be registered.
server.tool("async", {
  description: "async",
  handler: async () => "never",
});
// @ts-expect-error A callable then is rejected, even without PromiseLike.
server.tool("thenable", {
  description: "thenable",
  handler: () => ({ then() {} }),
});
// @ts-expect-error A union containing an asynchronous return is rejected.
server.tool("mixed", {
  description: "possibly async",
  handler: () => Math.random() > 0.5 ? "ready" : Promise.resolve("later"),
});

server.tools({
  first: {
    description: "first",
    middlewares: [loadRecord, checkPermission],
    handler: (input: { id: string }, context) => {
      const id: string = context.state.get("recordId");
      const allowed: boolean = context.state.get("allowed");
      return { id: input.id, record: id, allowed };
    },
  },
  next: {
    description: "next",
    middlewares: [],
    handler: (_input, context) => {
      const user: Principal = context.state.get("principal");
      // @ts-expect-error State is local to the first tool in this batch.
      context.state.get("recordId");
      return user;
    },
  },
});

server.tools(mcpToolDefine({
  valid: {
    description: "valid external definition",
    middlewares: [loadRecord, checkPermission],
    handler: (_input: {}, context: AppsScriptContext<WithPermission, WithPermission>) =>
      context.state.get("allowed"),
  },
}));
server.tools({
  invalid: {
    description: "invalid dependency",
    // @ts-expect-error A sibling tool does not supply the required state.
    middlewares: [checkPermission],
    handler: () => "",
  },
});
// @ts-expect-error An externally defined handler still has to be synchronous.
mcpToolDefine({
  invalid: {
    description: "async external definition",
    handler: async () => "never",
  },
});
