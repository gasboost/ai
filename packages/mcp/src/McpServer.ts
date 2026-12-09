import {
  AppsScriptMiddlewareChain,
  type AppsScriptContext,
  type AppsScriptPostRequest,
  type StateMap,
} from "@gasboost/app";
import { compileSchema, draft2020 } from "json-schema-library";
import type {
  BareToolSet,
  InvalidToolSet,
  McpObjectSchema,
  McpToolDefinition,
  McpToolSet,
  MiddlewareList,
  RegistrationCheck,
  RegistrationsCheck,
  ToolRegistration,
  ToolRegistrations,
} from "./definitions.js";
import {
  isProtocolVersion,
  isRecord,
  isRequestId,
  MCP_PROTOCOL_VERSIONS,
  rpcError,
  rpcErrors,
  textResponse,
  type McpProtocolVersion,
  type RpcError,
} from "./protocol.js";
import { isThenable, snapshotJson, toolResult } from "./result.js";

export type McpServerOptions = {
  name: string;
  version: string;
  /** Return a client-safe message. The default hides exception details. */
  onError?: (error: unknown, toolName: string) => string | undefined;
};

type Schema = {
  document: McpObjectSchema;
  accepts: (value: unknown) => boolean;
};

type RegisteredTool = {
  description: string;
  handler: McpToolDefinition["handler"];
  middlewares: MiddlewareList;
  input: Schema;
  output?: Schema;
};

class ProtocolError extends Error {
  constructor(readonly rpcError: RpcError) {
    super(rpcError[1]);
  }
}

function prepareSchema(schema: McpObjectSchema | undefined, name: string, field: string): Schema {
  if (schema?.type !== "object") {
    throw new Error(`Tool "${name}" needs an object ${field}. Use @gasboost/vite mcp() to generate schemas.`);
  }
  const document = snapshotJson(schema) as unknown as McpObjectSchema;
  const validator = compileSchema(document, {
    drafts: [draft2020],
    formatAssertion: false,
    throwOnInvalidSchema: true,
    throwOnInvalidRef: true,
  });
  return { document, accepts: (value) => isRecord(value) && validator.validate(value).valid };
}

function toolError(text: string) {
  return { isError: true, content: [{ type: "text", text }] };
}

export class McpServer<TState extends StateMap = {}> {
  private readonly registered = new Map<string, RegisteredTool>();
  private readonly serverInfo: { name: string; version: string };
  private readonly onError: McpServerOptions["onError"];

  constructor({ name, version, onError }: McpServerOptions) {
    if (typeof AppsScriptMiddlewareChain?.execute !== "function") {
      throw new Error("@gasboost/mcp requires the middleware chain API introduced by gasboost/app#88.");
    }
    this.serverInfo = { name, version };
    this.onError = onError;
  }

  public tool<TInput, TResult, const TChain extends MiddlewareList = readonly []>(
    name: string,
    definition: ToolRegistration<TState, TChain, TInput, TResult>,
    ...check: [RegistrationCheck<TState, TChain, TResult>] extends [never] ? [] : [never]
  ): this;
  public tool(name: string, definition: McpToolDefinition, ..._check: never[]): this {
    return this.register([[name, definition]]);
  }

  public tools<
    const TChains extends Record<string, MiddlewareList>,
  >(
    definitions: ToolRegistrations<TState, TChains>,
    ...check: [RegistrationsCheck<TState, TChains>] extends [never] ? [] : [never]
  ): this;
  public tools(definitions: BareToolSet<TState>): this;
  public tools<const TSet extends McpToolSet>(
    definitions: TSet,
    ...check: [InvalidToolSet<TState, TSet>] extends [never] ? [] : [never]
  ): this;
  public tools(definitions: McpToolSet, ..._check: never[]): this {
    return this.register(Object.entries(definitions));
  }

  private register(entries: [string, McpToolDefinition][]): this {
    const pending = entries.map(([name, definition]) => {
      if (!name.trim()) throw new Error("Tool name must not be empty.");
      if (this.registered.has(name)) throw new Error(`Tool "${name}" is already registered.`);

      const registered: RegisteredTool = {
        description: definition.description,
        handler: definition.handler,
        middlewares: [...(definition.middlewares ?? [])],
        input: prepareSchema(definition.inputSchema, name, "inputSchema"),
        output: definition.outputSchema === undefined
          ? undefined
          : prepareSchema(definition.outputSchema, name, "outputSchema"),
      };
      return [name, registered] as const;
    });

    for (const [name, tool] of pending) this.registered.set(name, tool);
    return this;
  }

  public handle(
    request: AppsScriptPostRequest,
    context: AppsScriptContext<TState, TState>,
  ): GoogleAppsScript.Content.TextOutput {
    let message: unknown;
    try {
      message = request.json();
    } catch {
      return textResponse(JSON.stringify(rpcError(null, rpcErrors.parse)));
    }

    if (
      !isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string" ||
      (Object.prototype.hasOwnProperty.call(message, "id") && !isRequestId(message.id))
    ) {
      return textResponse(JSON.stringify(rpcError(null, rpcErrors.request)));
    }

    // The supported methods that perform work are requests. Notifications,
    // including initialized, have no response or tool side effects.
    if (!isRequestId(message.id)) return textResponse("");

    const id = message.id;
    try {
      const version = this.readVersion(request);
      const result = this.dispatch(message.method, message.params, version, context);
      return textResponse(JSON.stringify({ jsonrpc: "2.0", id, result }));
    } catch (error) {
      const rpc = error instanceof ProtocolError ? error.rpcError : rpcErrors.internal;
      return textResponse(JSON.stringify(rpcError(id, rpc)));
    }
  }

  private readVersion(request: AppsScriptPostRequest): McpProtocolVersion | undefined {
    const versions = request.queries("mcpVersion");
    if (versions === undefined) return undefined;
    if (versions.length === 1 && isProtocolVersion(versions[0])) return versions[0];
    throw new ProtocolError(rpcErrors.params);
  }

  private dispatch(
    method: string,
    params: unknown,
    version: McpProtocolVersion | undefined,
    context: AppsScriptContext<TState, TState>,
  ) {
    if (params !== undefined && !isRecord(params)) throw new ProtocolError(rpcErrors.params);

    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        if (
          typeof requested !== "string" || !isRecord(params?.capabilities) ||
          !isRecord(params?.clientInfo) || typeof params.clientInfo.name !== "string" ||
          typeof params.clientInfo.version !== "string"
        ) {
          throw new ProtocolError(rpcErrors.params);
        }

        const protocolVersion = version ??
          (isProtocolVersion(requested) ? requested : MCP_PROTOCOL_VERSIONS[0]);
        return { protocolVersion, capabilities: { tools: {} }, serverInfo: this.serverInfo };
      }
      case "ping":
        return {};
      case "tools/list":
        if (params?.cursor !== undefined) throw new ProtocolError(rpcErrors.params);
        return {
          tools: Array.from(this.registered, ([name, tool]) => ({
            name,
            description: tool.description,
            inputSchema: tool.input.document,
            ...(version !== "2025-03-26" && tool.output && { outputSchema: tool.output.document }),
          })),
        };
      case "tools/call":
        return this.callTool(params, version !== "2025-03-26", context);
      default:
        throw new ProtocolError(rpcErrors.method);
    }
  }

  private callTool(
    params: Record<string, unknown> | undefined,
    structured: boolean,
    context: AppsScriptContext<TState, TState>,
  ) {
    const name = params?.name;
    const input = params?.arguments === undefined ? {} : params.arguments;
    if (typeof name !== "string" || !isRecord(input)) throw new ProtocolError(rpcErrors.params);

    const tool = this.registered.get(name);
    if (!tool) throw new ProtocolError(rpcErrors.params);
    if (!tool.input.accepts(input)) return toolError("Tool input does not match its schema.");

    let active = true;
    let asyncResult = false;
    const checkResult = (value: unknown): unknown => {
      if (isThenable(value)) {
        asyncResult = true;
        // A rejected native Promise must not become an unhandled rejection.
        if (value instanceof Promise) void value.catch(() => {});
        throw new Error("MCP tools must return synchronously.");
      }
      return value;
    };

    let result: unknown;
    try {
      // The chain and handler were checked together at registration. Each tool's
      // local state types are erased when it is stored in the heterogeneous map.
      const middlewares = tool.middlewares.map((middleware) =>
        (current: AppsScriptContext<any, any>, next: () => unknown) =>
          checkResult(middleware(current, () => {
            if (!active) throw new Error("MCP tool execution has finished.");
            return next();
          })),
      );
      result = AppsScriptMiddlewareChain.execute(
        context,
        (current) => checkResult(tool.handler(input, current)),
        middlewares as [],
      );
    } catch (error) {
      if (asyncResult) throw new ProtocolError(rpcErrors.internal);
      return toolError(this.publicError(error, name));
    } finally {
      active = false;
    }

    if (asyncResult) throw new ProtocolError(rpcErrors.internal);
    const json = result === undefined ? undefined : snapshotJson(result);
    if (tool.output && !tool.output.accepts(json)) throw new ProtocolError(rpcErrors.internal);
    return toolResult(json, structured);
  }

  private publicError(error: unknown, name: string): string {
    try {
      const message = this.onError?.(error, name);
      if (typeof message === "string") return message;
    } catch {
      // A failed error mapper must not expose either exception.
    }
    return "Tool execution failed.";
  }
}
