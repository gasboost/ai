import {
  AppsScriptMiddlewareChain,
  type AppsScriptContext,
  type AppsScriptPostRequest,
  type StateMap,
} from "@gasboost/app";
import type {
  BareToolSet,
  InvalidToolSet,
  McpToolDefinition,
  McpToolSet,
  MiddlewareList,
  RegistrationCheck,
  RegistrationsCheck,
  ToolErrorMapper,
  ToolOutput,
  ToolRegistration,
  ToolRegistrations,
} from "./definitions.js";
import { McpProtocol } from "./protocol.js";
import { McpToolRegistry } from "./McpToolRegistry.js";

export type McpServerOptions = {
  name: string;
  version: string;
  /** Return a client-safe message. The default hides exception details. */
  onError?: ToolErrorMapper;
};

export class McpServer<TState extends StateMap = {}> {
  private readonly registry: McpToolRegistry;
  private readonly protocol: McpProtocol;

  constructor({ name, version, onError }: McpServerOptions) {
    if (typeof AppsScriptMiddlewareChain?.execute !== "function") {
      throw new Error("@gasboost/mcp requires @gasboost/app 5.6.0 or later.");
    }
    this.registry = new McpToolRegistry(onError);
    this.protocol = new McpProtocol({ name, version }, this.registry);
  }

  public tool<TInput, TResult extends ToolOutput, const TChain extends MiddlewareList = readonly []>(
    name: string,
    definition: ToolRegistration<TState, TChain, TInput, TResult>,
    ...check: [RegistrationCheck<TState, TChain>] extends [never] ? [] : [never]
  ): this;
  public tool(name: string, definition: McpToolDefinition, ..._check: never[]): this {
    this.registry.register([[name, definition]]);
    return this;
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
    this.registry.register(Object.entries(definitions));
    return this;
  }

  public handle(
    request: AppsScriptPostRequest,
    context: AppsScriptContext<TState, TState>,
  ): GoogleAppsScript.Content.TextOutput {
    return this.protocol.handle(request, context);
  }
}
