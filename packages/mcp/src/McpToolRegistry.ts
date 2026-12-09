import type { McpToolDefinition, ToolErrorMapper } from "./definitions.js";
import { McpTool } from "./McpTool.js";

export class McpToolRegistry {
  private readonly tools = new Map<string, McpTool>();

  constructor(private readonly onError: ToolErrorMapper | undefined) {}

  public register(entries: [string, McpToolDefinition][]): void {
    const pending = entries.map(([name, definition]) => {
      if (!name.trim()) throw new Error("Tool name must not be empty.");
      if (this.tools.has(name)) throw new Error(`Tool "${name}" is already registered.`);
      return new McpTool(name, definition, this.onError);
    });

    for (const tool of pending) this.tools.set(tool.name, tool);
  }

  public get(name: string): McpTool | undefined {
    return this.tools.get(name);
  }

  public list(structured: boolean) {
    return Array.from(this.tools.values(), (tool) => tool.describe(structured));
  }
}
