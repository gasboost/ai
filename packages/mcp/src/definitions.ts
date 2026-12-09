import type {
  AppsScriptContext,
  AppsScriptMiddleware,
  MiddlewareChainOutput,
  StateMap,
  ValidMiddlewareChain,
} from "@gasboost/app";
import type { JsonSchema, JsonValue, ToolDefinition } from "@gasboost/tool";

export type McpObjectSchema = JsonSchema & { type: "object" };

export type ToolOutput = JsonValue | void;
export type ToolErrorMapper = (error: unknown, toolName: string) => string | undefined;
type ToolHandler = (...args: any[]) => ToolOutput;

export type McpToolDefinition<
  THandler extends ToolHandler = ToolHandler,
  TMiddlewares extends MiddlewareList = MiddlewareList,
> = Omit<ToolDefinition<THandler>, "parameters"> & {
  middlewares?: TMiddlewares;
  /** Injected by the build transform from the handler's first parameter. */
  inputSchema?: McpObjectSchema;
  /** Injected by the build transform for object results. */
  outputSchema?: McpObjectSchema;
};

export type McpToolSet = Record<string, McpToolDefinition>;

export type MiddlewareList = readonly AppsScriptMiddleware<any, any>[];

type ChainContext<TState extends StateMap, TChain extends MiddlewareList> =
  AppsScriptContext<
    MiddlewareChainOutput<TState, TChain>,
    MiddlewareChainOutput<TState, TChain>
  >;

export type ToolRegistration<
  TState extends StateMap,
  TChain extends MiddlewareList,
  TInput,
  TResult extends ToolOutput,
> = McpToolDefinition<
  (input: TInput, context: ChainContext<TState, NoInfer<TChain>>) => TResult,
  readonly [...TChain]
>;

export type ToolRegistrations<
  TState extends StateMap,
  TChains extends Record<string, MiddlewareList>,
> = {
  [Name in keyof TChains]: {
    description: string;
    inputSchema?: McpObjectSchema;
    outputSchema?: McpObjectSchema;
    middlewares: readonly [...TChains[Name]];
    handler: (input: any, context: ChainContext<TState, TChains[Name]>) => ToolOutput;
  };
};

export type RegistrationCheck<TState extends StateMap, TChain extends MiddlewareList> =
  [TChain] extends [ValidMiddlewareChain<TState, TChain>] ? never : true;

export type RegistrationsCheck<TState extends StateMap, TChains extends Record<string, MiddlewareList>> = {
  [Name in keyof TChains]: RegistrationCheck<TState, TChains[Name]>;
}[keyof TChains];

export type BareToolSet<TState extends StateMap> = Record<string,
  ToolRegistration<TState, readonly [], any, ToolOutput>
>;

type ToolChain<T extends McpToolDefinition> = "middlewares" extends keyof T
  ? [NonNullable<T["middlewares"]>] extends [never] ? readonly [] : NonNullable<T["middlewares"]>
  : readonly [];

export type InvalidToolSet<TState extends StateMap, TSet extends McpToolSet> = {
  [Name in keyof TSet]: CheckTool<TState, TSet[Name]>;
}[keyof TSet];

type CheckTool<TState extends StateMap, T extends McpToolDefinition> =
  // Definitions stored elsewhere must declare their context instead of inheriting any
  // from the broad ToolHandler constraint. Contextual batches use ToolRegistrations.
  0 extends (1 & Parameters<T["handler"]>[1]) ? true :
  T["handler"] extends (input: any, context: ChainContext<TState, ToolChain<T>>) => unknown
    ? RegistrationCheck<TState, ToolChain<T>>
    : true;

export function mcpToolDefine<const T extends McpToolSet>(tools: T): T {
  return tools;
}
