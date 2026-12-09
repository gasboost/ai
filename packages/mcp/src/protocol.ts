import type { AppsScriptContext, AppsScriptPostRequest } from "@gasboost/app";
import { JsonData } from "./JsonData.js";
import type { McpToolRegistry } from "./McpToolRegistry.js";

const latestVersion = "2025-11-25";
const legacyVersion = "2025-03-26";
const modernVersions = [latestVersion, "2025-06-18"] as const;
export const MCP_PROTOCOL_VERSIONS = [...modernVersions, legacyVersion] as const;
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];

type RequestId = string | number;

const rpcErrors = {
  parse: [-32700, "Parse error"],
  request: [-32600, "Invalid Request"],
  method: [-32601, "Method not found"],
  params: [-32602, "Invalid params"],
  internal: [-32603, "Internal error"],
} as const;

type RpcError = (typeof rpcErrors)[keyof typeof rpcErrors];

class RpcResponse {
  constructor(private readonly message?: object) {}

  public static failure(id: RequestId | null, [code, message]: RpcError): GoogleAppsScript.Content.TextOutput {
    return new RpcResponse({ jsonrpc: "2.0", id, error: { code, message } }).toTextOutput();
  }

  public static success(id: RequestId, result: unknown): GoogleAppsScript.Content.TextOutput {
    return new RpcResponse({ jsonrpc: "2.0", id, result }).toTextOutput();
  }

  public toTextOutput(): GoogleAppsScript.Content.TextOutput {
    const body = this.message === undefined ? "" : JSON.stringify(this.message);
    return ContentService.createTextOutput(body).setMimeType(ContentService.MimeType.JSON);
  }
}

class ProtocolMode {
  constructor(private readonly pinnedVersion?: McpProtocolVersion) {}

  public static from(request: AppsScriptPostRequest): ProtocolMode | undefined {
    const versions = request.queries("mcpVersion");
    if (versions === undefined) return new ProtocolMode();
    if (versions.length !== 1) return undefined;

    const pinned = MCP_PROTOCOL_VERSIONS.find((version) => version === versions[0]);
    return pinned === undefined ? undefined : new ProtocolMode(pinned);
  }

  public get structured(): boolean {
    return this.pinnedVersion !== legacyVersion;
  }

  public negotiate(requested: string): McpProtocolVersion {
    return this.pinnedVersion ?? modernVersions.find((version) => version === requested) ?? latestVersion;
  }
}

export class McpProtocol {
  constructor(
    private readonly serverInfo: { name: string; version: string },
    private readonly registry: McpToolRegistry,
  ) {}

  public handle(
    request: AppsScriptPostRequest,
    context: AppsScriptContext<any, any>,
  ): GoogleAppsScript.Content.TextOutput {
    let message: unknown;
    try {
      message = request.json();
    } catch {
      return RpcResponse.failure(null, rpcErrors.parse);
    }

    if (!JsonData.isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return RpcResponse.failure(null, rpcErrors.request);
    }

    // The supported methods that perform work are requests. Notifications have no side effects.
    if (!Object.prototype.hasOwnProperty.call(message, "id")) return new RpcResponse().toTextOutput();
    const { id, params } = message;
    if (typeof id !== "string" && !(typeof id === "number" && Number.isFinite(id))) {
      return RpcResponse.failure(null, rpcErrors.request);
    }

    try {
      const mode = ProtocolMode.from(request);
      if (!mode || (params !== undefined && !JsonData.isObject(params))) {
        return RpcResponse.failure(id, rpcErrors.params);
      }

      switch (message.method) {
        case "initialize": {
          const requested = params?.protocolVersion;
          if (
            typeof requested !== "string" || !JsonData.isObject(params?.capabilities) ||
            !JsonData.isObject(params?.clientInfo) || typeof params.clientInfo.name !== "string" ||
            typeof params.clientInfo.version !== "string"
          ) {
            return RpcResponse.failure(id, rpcErrors.params);
          }
          return RpcResponse.success(id, {
            protocolVersion: mode.negotiate(requested),
            capabilities: { tools: {} },
            serverInfo: this.serverInfo,
          });
        }
        case "ping":
          return RpcResponse.success(id, {});
        case "tools/list":
          if (params?.cursor !== undefined) return RpcResponse.failure(id, rpcErrors.params);
          return RpcResponse.success(id, { tools: this.registry.list(mode.structured) });
        case "tools/call": {
          const name = params?.name;
          const input = params?.arguments === undefined ? {} : params.arguments;
          if (typeof name !== "string" || !JsonData.isObject(input)) {
            return RpcResponse.failure(id, rpcErrors.params);
          }
          const tool = this.registry.get(name);
          if (!tool) return RpcResponse.failure(id, rpcErrors.params);
          return RpcResponse.success(id, tool.execute(input, context, mode.structured));
        }
        default:
          return RpcResponse.failure(id, rpcErrors.method);
      }
    } catch {
      return RpcResponse.failure(id, rpcErrors.internal);
    }
  }
}
