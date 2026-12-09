export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];

export function isProtocolVersion(value: string): value is McpProtocolVersion {
  return MCP_PROTOCOL_VERSIONS.some((version) => version === value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type RequestId = string | number;

export function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value));
}

export const rpcErrors = {
  parse: [-32700, "Parse error"],
  request: [-32600, "Invalid Request"],
  method: [-32601, "Method not found"],
  params: [-32602, "Invalid params"],
  internal: [-32603, "Internal error"],
} as const;

export type RpcError = (typeof rpcErrors)[keyof typeof rpcErrors];

export function rpcError(id: RequestId | null, [code, message]: RpcError) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export function textResponse(body: string): GoogleAppsScript.Content.TextOutput {
  return ContentService.createTextOutput(body).setMimeType(ContentService.MimeType.JSON);
}
