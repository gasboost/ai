import { AppsScript, AppsScriptRouter, type AppsScriptPostRequest } from "@gasboost/app";
import { McpServer, mcpToolDefine } from "./index.js";
// Schemas below stand in for the build output of the dev#82 transform.
const mcp = new McpServer({ name: "gas-test", version: "1" }).tools(mcpToolDefine({
  double: {
    description: "Double an integer",
    inputSchema: {
      type: "object",
      properties: { amount: { $ref: "#/$defs/amount" } },
      $defs: { amount: { type: "integer" } },
      required: ["amount"],
    },
    outputSchema: {
      type: "object",
      properties: { doubled: { type: "integer" } },
      required: ["doubled"],
    },
    handler: ({ amount }: { amount: number }) => ({ doubled: amount * 2 }),
  },
}));
const router = new AppsScriptRouter<AppsScriptPostRequest>().route("mcp", (request, context) => mcp.handle(request, context));
const app = new AppsScript().post((request, context) =>
  router.dispatch(request.query("path"), request, context)
);
export function doPost(event: GoogleAppsScript.Events.DoPost): GoogleAppsScript.Content.TextOutput {
  return app.callPost(event) as GoogleAppsScript.Content.TextOutput;
}
