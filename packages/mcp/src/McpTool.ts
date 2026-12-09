import { AppsScriptMiddlewareChain, type AppsScriptContext } from "@gasboost/app";
import { compileSchema, draft2020 } from "json-schema-library";
import type { McpObjectSchema, McpToolDefinition, MiddlewareList, ToolErrorMapper } from "./definitions.js";
import { JsonData } from "./JsonData.js";

class ToolSchema {
  public readonly document: McpObjectSchema;
  private readonly validator: ReturnType<typeof compileSchema>;

  constructor(schema: McpObjectSchema | undefined, name: string, field: string) {
    if (schema?.type !== "object") {
      throw new Error(`Tool "${name}" needs an object ${field}. Use @gasboost/vite mcp() to generate schemas.`);
    }
    this.document = JsonData.snapshot(schema) as unknown as McpObjectSchema;
    this.validator = compileSchema(this.document, {
      drafts: [draft2020],
      formatAssertion: false,
      throwOnInvalidSchema: true,
      throwOnInvalidRef: true,
    });
  }

  public accepts(value: unknown): boolean {
    return JsonData.isObject(value) && this.validator.validate(value).valid;
  }
}

class SynchronousToolRun {
  private active = true;
  private asyncResult = false;

  public get rejectedAsyncResult(): boolean {
    return this.asyncResult;
  }

  public advance(next: () => unknown): unknown {
    if (!this.active) throw new Error("MCP tool execution has finished.");
    return next();
  }

  public accept(value: unknown): unknown {
    if (value != null && typeof (value as { then?: unknown }).then === "function") {
      this.asyncResult = true;
      // A rejected native Promise must not become an unhandled rejection.
      if (value instanceof Promise) void value.catch(() => {});
      throw new Error("MCP tools must return synchronously.");
    }
    return value;
  }

  public close(): void {
    this.active = false;
  }
}

class ToolResult {
  public static failure(text: string) {
    return { isError: true, content: [{ type: "text", text }] };
  }

  public static success(value: unknown, output: ToolSchema | undefined, structured: boolean) {
    const json = value === undefined ? undefined : JsonData.snapshot(value);
    if (output && !output.accepts(json)) throw new Error("Tool output does not match its schema.");
    if (json === undefined) return { content: [] };
    const text = typeof json === "string" ? json : JSON.stringify(json);
    const content = [{ type: "text", text }];
    return structured && JsonData.isObject(json) ? { content, structuredContent: json } : { content };
  }
}

export class McpTool {
  private readonly description: string;
  private readonly handler: McpToolDefinition["handler"];
  private readonly middlewares: MiddlewareList;
  private readonly input: ToolSchema;
  private readonly output?: ToolSchema;

  constructor(
    public readonly name: string,
    definition: McpToolDefinition,
    private readonly onError: ToolErrorMapper | undefined,
  ) {
    this.description = definition.description;
    this.handler = definition.handler;
    this.middlewares = [...(definition.middlewares ?? [])];
    this.input = new ToolSchema(definition.inputSchema, name, "inputSchema");
    if (definition.outputSchema !== undefined) {
      this.output = new ToolSchema(definition.outputSchema, name, "outputSchema");
    }
  }

  public describe(structured: boolean) {
    return {
      name: this.name,
      description: this.description,
      inputSchema: this.input.document,
      ...(structured && this.output && { outputSchema: this.output.document }),
    };
  }

  public execute(input: Record<string, unknown>, context: AppsScriptContext<any, any>, structured: boolean) {
    if (!this.input.accepts(input)) return ToolResult.failure("Tool input does not match its schema.");

    const run = new SynchronousToolRun();
    let result: unknown;
    try {
      // Registration checks each tool's chain and handler together before their state types are erased.
      const middlewares = this.middlewares.map((middleware) =>
        (current: AppsScriptContext<any, any>, next: () => unknown) =>
          run.accept(middleware(current, () => run.advance(next))),
      );
      const handler = this.handler;
      result = AppsScriptMiddlewareChain.execute(
        context,
        (current) => run.accept(handler(input, current)),
        middlewares as [],
      );
    } catch (error) {
      if (run.rejectedAsyncResult) throw error;
      try {
        const message = this.onError?.(error, this.name);
        if (typeof message === "string") return ToolResult.failure(message);
      } catch {
        // A failed error mapper must not expose either exception.
      }
      return ToolResult.failure("Tool execution failed.");
    } finally {
      run.close();
    }

    if (run.rejectedAsyncResult) throw new Error("MCP tools must return synchronously.");
    return ToolResult.success(result, this.output, structured);
  }
}
