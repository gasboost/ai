import type { JsonObject } from "@gasboost/tool";
import {
  AppsScript,
  AppsScriptPostRequest,
  AppsScriptRouter,
  type AppsScriptContext,
  type AppsScriptMiddleware,
} from "@gasboost/app";
import { AppsScriptAuth, AppsScriptAuthorization, type StoredPat, type User } from "@gasboost/auth";
import { AuthorizationPolicy } from "@gasboost/auth/authorization";
import { authorization, patAuthentication, type AuthState } from "@gasboost/auth-app";
import {
  InMemoryCacheService,
  InMemoryContext,
  InMemoryPropertiesService,
  InMemorySession,
  OAuthScope,
  SecurityPolicy,
} from "@gasboost/fake-core";
import { NodeUtilities } from "@gasboost/fake-node";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { McpServer, mcpToolDefine, type McpObjectSchema } from "./index.js";

const emptySchema: McpObjectSchema = { type: "object", additionalProperties: false };
const inputSchema: McpObjectSchema = {
  type: "object",
  properties: { count: { $ref: "#/$defs/count" } },
  $defs: { count: { type: "integer" } },
  required: ["count"],
  additionalProperties: false,
};
const outputSchema: McpObjectSchema = {
  type: "object",
  properties: { total: { type: "integer" } },
  required: ["total"],
  additionalProperties: false,
};

function postEvent(body: string, parameters: Record<string, string[]> = {}): GoogleAppsScript.Events.DoPost {
  return {
    parameter: Object.fromEntries(Object.entries(parameters).map(([key, values]) => [key, values[0]])),
    parameters,
    queryString: "",
    contextPath: "",
    pathInfo: "",
    contentLength: body.length,
    postData: { contents: body, length: body.length, name: "postData", type: "application/json" },
  };
}

function stubContentService() {
  vi.stubGlobal("ContentService", {
    MimeType: { JSON: "JSON" },
    createTextOutput: (body: string) => ({
      getContent: () => body,
      setMimeType(type: string) {
        expect(type).toBe("JSON");
        return this;
      },
    }),
  });
}

function request(method: string, params?: unknown, id: number | string = 1) {
  return { jsonrpc: "2.0", id, method, params };
}

function call(name: string, args?: unknown) {
  return request("tools/call", { name, arguments: args });
}

function wrap(server: McpServer) {
  const app = new AppsScript().post((event, context) => server.handle(event, context));
  return (message: unknown, versions?: string[]) => {
    const body = typeof message === "string" ? message : JSON.stringify(message);
    const parameters = versions ? { mcpVersion: versions } : undefined;
    const output = app.callPost(postEvent(body, parameters)) as GoogleAppsScript.Content.TextOutput;
    return output.getContent() ? JSON.parse(output.getContent()) : "";
  };
}

const serverOptions = { name: "example", version: "1.0.0" };
const tool = { description: "count", inputSchema, outputSchema, handler: ({ count }: { count: number }) => ({ total: count }) };

beforeEach(stubContentService);
afterEach(() => vi.unstubAllGlobals());

describe("JSON-RPC", () => {
  const invoke = wrap(new McpServer(serverOptions).tool("count", tool));

  it.each([
    ["2025-03-26", "2025-11-25"],
    ["2025-06-18", "2025-06-18"],
    ["2025-11-25", "2025-11-25"],
    ["unrecognized", "2025-11-25"],
  ])("negotiates %s as %s on the default URL", (version, agreed) => {
    const initialization = request("initialize", {
      protocolVersion: version, capabilities: {}, clientInfo: { name: "tester", version: "1" },
    });
    expect(invoke(initialization)).toEqual({
      jsonrpc: "2.0", id: 1,
      result: {
        protocolVersion: agreed,
        capabilities: { tools: {} }, serverInfo: serverOptions,
      },
    });
    expect(invoke(initialization, ["2025-03-26"]).result.protocolVersion).toBe("2025-03-26");
  });

  it("handles ping, preserving the request ID, and acknowledges notifications with an empty body", () => {
    expect(invoke(request("ping", undefined, "p"))).toEqual({ jsonrpc: "2.0", id: "p", result: {} });
    expect(invoke({ jsonrpc: "2.0", method: "notifications/initialized" })).toBe("");
    expect(invoke({ jsonrpc: "2.0", method: "unknown" })).toBe("");
  });

  it.each([
    ["{", -32700, null],
    [[], -32600, null],
    [{ jsonrpc: "1.0", id: 1, method: "ping" }, -32600, null],
    [{ jsonrpc: "2.0", id: null, method: "ping" }, -32600, null],
    [request("resources/list"), -32601, 1],
    [request("initialize", { protocolVersion: "2025-11-25" }), -32602, 1],
    [request("tools/list", { cursor: "invalid" }), -32602, 1],
    [request("tools/call", []), -32602, 1],
    [call("count", null), -32602, 1],
    [call("unregistered"), -32602, 1],
  ])("returns the expected RPC error for %j", (message, code, id) => {
    expect(invoke(message)).toMatchObject({ jsonrpc: "2.0", id, error: { code } });
  });

  it.each([
    { versions: undefined, agreed: "2025-11-25", structured: true },
    { versions: ["2025-03-26"], agreed: "2025-03-26", structured: false },
  ])("keeps an older client's initialize, list, and call in the URL's mode ($agreed)", ({ versions, agreed, structured }) => {
    const initialization = request("initialize", {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "tester", version: "1" },
    });
    expect(invoke(initialization, versions).result.protocolVersion).toBe(agreed);
    expect(invoke({ jsonrpc: "2.0", method: "notifications/initialized" }, versions)).toBe("");

    expect(invoke(request("tools/list"), versions).result.tools).toEqual([{
      name: "count", description: "count", inputSchema, ...(structured && { outputSchema }),
    }]);
    expect(invoke(call("count", { count: 2 }), versions).result).toEqual({
      content: [{ type: "text", text: '{"total":2}' }],
      ...(structured && { structuredContent: { total: 2 } }),
    });
  });

  it("rejects unsupported or ambiguous URL versions", () => {
    expect(invoke(request("ping"), ["bad"]).error.code).toBe(-32602);
    expect(invoke(request("ping"), ["2025-03-26", "2025-06-18"]).error.code).toBe(-32602);
    expect(invoke(request("ping"), [""]).error.code).toBe(-32602);
  });
});

describe("tool registration and execution", () => {
  it("accepts one or many definitions and registers a batch atomically", () => {
    const server = new McpServer(serverOptions)
      .tool("one", tool)
      .tools(mcpToolDefine({ two: tool }));
    const list = () => wrap(server)(request("tools/list")).result.tools.map((entry: { name: string }) => entry.name);
    expect(() => server.tool("one", tool)).toThrow("already registered");
    expect(() => server.tools({ three: tool, one: tool })).toThrow("already registered");
    expect(() => server.tools({ three: tool, broken: { description: "broken", handler: () => {} } })).toThrow("inputSchema");
    expect(list()).toEqual(["one", "two"]);
  });

  it("validates input before tool middleware and leaves notifications side-effect free", () => {
    const middleware = vi.fn((_context: AppsScriptContext, next: () => unknown) => next());
    const handler = vi.fn(tool.handler);
    const invoke = wrap(new McpServer(serverOptions).tool("count", { ...tool, middlewares: [middleware], handler }));
    invoke(request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "x", version: "1" } }));
    invoke(request("tools/list"));
    expect(invoke({ jsonrpc: "2.0", method: "tools/call", params: { name: "count", arguments: { count: 1 } } })).toBe("");
    for (const input of [{ count: "private" }, { count: 1.5 }, { count: 1, extra: true }, {}]) {
      const result = invoke(call("count", input)).result;
      expect(result).toEqual({ isError: true, content: [{ type: "text", text: "Tool input does not match its schema." }] });
    }
    expect(middleware).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(invoke(call("count", { count: 2 })).result.structuredContent).toEqual({ total: 2 });
    expect(middleware).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledOnce();
  });

  it.each([
    ["hello", "hello"], [0, "0"], [false, "false"], [null, "null"], [[1, "a"], '[1,"a"]'],
  ])("serializes %j as text", (value, text) => {
    const invoke = wrap(new McpServer(serverOptions).tool("echo", {
      description: "echo", inputSchema: emptySchema, handler: () => value,
    }));
    expect(invoke(call("echo")).result).toEqual({ content: [{ type: "text", text }] });
  });

  it("returns empty content for void", () => {
    const invoke = wrap(new McpServer(serverOptions).tool("void", {
      description: "void", inputSchema: emptySchema, handler: () => {},
    }));
    expect(invoke(call("void")).result).toEqual({ content: [] });
  });

  it.each([
    { mode: "modern", versions: undefined },
    { mode: "legacy", versions: ["2025-03-26"] },
  ])("keeps output failures internal in $mode mode", ({ versions }) => {
    const cyclic: JsonObject = {};
    const returnsDate: () => void = () => new Date();
    cyclic.self = cyclic;
    const malformed = new McpServer(serverOptions)
      .tool("schema", { ...tool, handler: () => ({ total: "secret" }) })
      .tool("cyclic", { ...tool, outputSchema: undefined, handler: () => cyclic })
      .tool("infinite", { ...tool, outputSchema: undefined, handler: () => Infinity })
      .tool("date", { ...tool, outputSchema: undefined, handler: returnsDate });
    const invoke = wrap(malformed);
    for (const name of ["schema", "cyclic", "infinite", "date"]) {
      expect(invoke(call(name, { count: 2 }), versions)).toEqual({
        jsonrpc: "2.0", id: 1, error: { code: -32603, message: "Internal error" },
      });
    }
  });

  it("hides error details by default and uses only the mapper's safe message", () => {
    const failure = new Error("password=secret");
    const definition = {
      description: "fail", inputSchema: emptySchema, handler: () => { throw failure; },
    };
    const defaultInvoke = wrap(new McpServer(serverOptions).tool("fail", definition));
    const onError = vi.fn(() => "Please retry.");
    const customInvoke = wrap(new McpServer({ ...serverOptions, onError }).tool("fail", definition));
    const throwingMapper = wrap(new McpServer({
      ...serverOptions, onError: () => { throw new Error("mapper secret"); },
    }).tool("fail", definition));
    expect(defaultInvoke(call("fail")).result).toEqual({
      isError: true, content: [{ type: "text", text: "Tool execution failed." }],
    });
    expect(customInvoke(call("fail")).result.content[0].text).toBe("Please retry.");
    expect(onError).toHaveBeenCalledWith(failure, "fail");
    expect(throwingMapper(call("fail"))).toEqual(defaultInvoke(call("fail")));
  });

  it("rejects asynchronous middleware synchronously and prevents late next() calls", async () => {
    const handler = vi.fn(() => "called");
    const late = vi.fn();
    const middleware: AppsScriptMiddleware = async (_context, next) => {
      await Promise.resolve();
      try {
        next();
      } catch (error) {
        late(error);
      }
    };
    const invoke = wrap(new McpServer(serverOptions).tool("async", {
      description: "async middleware", inputSchema: emptySchema, handler, middlewares: [middleware],
    }));
    expect(invoke(call("async")).error.code).toBe(-32603);
    await Promise.resolve();
    expect(late).toHaveBeenCalledOnce();
    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects thenables even if middleware swallows the return or exception", () => {
    const then = vi.fn();
    const middleware: AppsScriptMiddleware = (_context, next) => {
      try { next(); } catch { return "masked"; }
      return "masked";
    };
    const handler: () => void = () => ({ then });
    const invoke = wrap(new McpServer(serverOptions).tool("then", {
      description: "thenable", inputSchema: emptySchema, handler, middlewares: [middleware],
    }));
    expect(invoke(call("then")).error.code).toBe(-32603);
    expect(then).not.toHaveBeenCalled();
  });

  it("uses the same Context and State through App, Router and Tool middleware", () => {
    type Outer = { source: string };
    type Local = Outer & { count: number };
    const order: string[] = [];
    let outerContext: object;
    let outerState: object;
    const shared: AppsScriptMiddleware<{}, Outer> = (context, next) => {
      order.push("app");
      outerContext = context;
      outerState = context.state;
      context.state.set("source", "web");
      return next();
    };
    const route: AppsScriptMiddleware<Outer> = (context, next) => {
      order.push("route");
      expect(context).toBe(outerContext);
      return next();
    };
    const local: AppsScriptMiddleware<Outer, Local> = (context, next) => {
      order.push("tool");
      expect(context.state).toBe(outerState);
      context.state.set("count", 1);
      return next();
    };
    const stop: AppsScriptMiddleware = () => "stopped";
    const callTwice: AppsScriptMiddleware = (_context, next) => {
      next();
      return next();
    };
    const server = new McpServer<Outer>(serverOptions).tools({
      count: {
        description: "count", inputSchema: emptySchema, middlewares: [local],
        handler: (_input, context) => {
          order.push("handler");
          expect(context).toBe(outerContext);
          expect(context.state).toBe(outerState);
          const { request } = context.invocation as { request: AppsScriptPostRequest };
          expect(request.query("path")).toBe("mcp");
          return { source: context.state.get("source"), count: context.state.get("count") };
        },
      },
      short: {
        description: "short circuit", inputSchema: emptySchema, middlewares: [stop],
        handler: () => { throw new Error("unreachable"); },
      },
      twice: {
        description: "duplicate next", inputSchema: emptySchema, middlewares: [callTwice],
        handler: () => "called once",
      },
    });
    const router = new AppsScriptRouter<AppsScriptPostRequest, Outer>()
      .route("mcp", (request, context) => server.handle(request, context), [route]);
    const app = new AppsScript().use(shared)
      .post((request, context) => router.dispatch(request.query("path"), request, context));
    const invoke = (name: string) => {
      const result = app.callPost(postEvent(JSON.stringify(call(name)), { path: ["mcp"] })) as GoogleAppsScript.Content.TextOutput;
      return JSON.parse(result.getContent()).result;
    };

    expect(invoke("count").structuredContent).toEqual({ source: "web", count: 1 });
    expect(order).toEqual(["app", "route", "tool", "handler"]);
    expect(invoke("short").content[0].text).toBe("stopped");
    expect(invoke("twice").isError).toBe(true);
  });
});

it("runs real PAT authentication and authorization while keeping RPC available", async () => {
  const records = new Map<string, StoredPat>();
  const users = new Map<string, User>();
  const auth = new AppsScriptAuth({
    appsScript: { enabled: true, isSignupEnabled: true },
    pat: { enabled: true },
    session: { storageType: "cache" },
    runtime: {
      utilities: new NodeUtilities(),
      cacheService: new InMemoryCacheService(),
      propertiesService: new InMemoryPropertiesService(),
      session: new InMemorySession(new InMemoryContext(
        "owner@example.com", "user@example.com",
        { type: "WEB_APP", executeAs: "USER" },
        new SecurityPolicy([OAuthScope.USERINFO_EMAIL]),
        "ja", "Asia/Tokyo",
      )),
    },
    repository: {
      user: {
        find: (id) => users.get(id) ?? null,
        create: (user) => {
          users.set(user.id, user);
          return user;
        },
      },
      account: { findByIdentity: () => null, create: (account) => account },
      passwordCredential: { findByResetTokenHash: () => null, save: () => {} },
      pat: {
        create: (pat) => { records.set(pat.id, pat); },
        listByUserId: (id) => [...records.values()].filter((pat) => pat.userId === id),
        findByTokenHash: (hash) => [...records.values()].find((pat) => pat.tokenHash === hash) ?? null,
        revoke: (id, revokedAt) => {
          const pat = records.get(id);
          if (pat) records.set(id, { ...pat, revokedAt });
        },
      },
    },
  });
  const { user } = auth.signUp.appsScript({ name: "Test user" });
  const { token, pat } = auth.pat.create(user.id, {
    name: "local MCP", expiresAt: null, permissions: ["project:read"],
  });
  const policy = new AuthorizationPolicy({ project: ["read", "write"] })
    .linkRole("member", { project: ["read", "write"] });
  const access = new AppsScriptAuthorization({
    policy,
    repository: {
      role: { findByUserId: () => ["member"], assign: () => {}, revoke: () => {} },
      permission: { findByUserId: () => [], set: () => {}, revoke: () => {} },
    },
  });

  const execute = vi.fn(() => "ok");
  const server = new McpServer<AuthState>(serverOptions)
    .tool("read", {
      description: "read", inputSchema: emptySchema,
      middlewares: [authorization(access, { project: ["read"] })],
      handler: (_input, context) => {
        execute();
        return context.state.get("principal").userId;
      },
    })
    .tool("write", {
      description: "write", inputSchema: emptySchema,
      middlewares: [authorization(access, { project: ["write"] })],
      handler: execute,
    });
  const router = new AppsScriptRouter<AppsScriptPostRequest>()
    .route("mcp", (request, context) => server.handle(request, context), [patAuthentication(auth)]);
  const app = new AppsScript()
    .post((request, context) => router.dispatch(request.query("path"), request, context))
    .call("health", () => "ok");
  const invoke = (message: unknown, patValues: string[] = [token]) => {
    const response = app.callPost(postEvent(
      JSON.stringify(message),
      { path: ["mcp"], pat: patValues },
    )) as GoogleAppsScript.Content.TextOutput;
    return JSON.parse(response.getContent());
  };

  expect(invoke(request("tools/list")).result.tools.map((tool: { name: string }) => tool.name))
    .toEqual(["read", "write"]);
  expect(invoke(call("read")).result.content[0].text).toBe(user.id);
  expect(invoke(call("write")).result).toEqual({
    isError: true, content: [{ type: "text", text: "Tool execution failed." }],
  });
  expect(execute).toHaveBeenCalledOnce();
  expect(() => invoke(call("read"), [])).toThrow(expect.objectContaining({ code: "UNAUTHORIZED" }));
  expect(() => invoke(call("read"), [token, token])).toThrow(expect.objectContaining({ code: "UNAUTHORIZED" }));
  expect((await app.dispatch("health")).contents).toBe('"ok"');
  auth.pat.revoke(pat.id);
  expect(() => invoke(call("read"))).toThrow(expect.objectContaining({ code: "UNAUTHORIZED" }));
  expect(execute).toHaveBeenCalledOnce();
});
