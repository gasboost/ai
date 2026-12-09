import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "gasboost-ai-pack-"));
const destination = process.argv[2] ? resolve(process.argv[2]) : scratch;

function run(command, args, cwd = scratch) {
  return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

try {
  mkdirSync(destination, { recursive: true });
  const toolManifest = JSON.parse(readFileSync(join(root, "packages", "tool", "package.json"), "utf8"));
  const tarballs = ["tool", "agent", "mcp"].map((name) => {
    const manifest = JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8"));
    run("pnpm", ["pack", "--pack-destination", destination], join(root, "packages", name));
    const tarball = join(destination, `gasboost-${name}-${manifest.version}.tgz`);
    const files = run("tar", ["-tzf", tarball]).trim().split("\n");
    assert(files.includes("package/dist/index.js"), `${tarball} is missing dist/index.js`);
    assert(files.includes("package/dist/index.d.ts"), `${tarball} is missing dist/index.d.ts`);
    assert(files.every((file) => !file.includes("/src/") && !file.includes("node_modules")));
    const packed = JSON.parse(run("tar", ["-xOf", tarball, "package/package.json"]));
    assert.equal(packed.name, manifest.name);
    assert.equal(packed.version, manifest.version);
    assert(!JSON.stringify(packed).match(/workspace:|file:/));
    if (name !== "tool") {
      // Verify the manifest before the smoke test overrides the unpublished Tool dependency.
      assert.equal(packed.dependencies[toolManifest.name], toolManifest.version);
    }
    return tarball;
  });
  const appManifest = join(root, "packages", "mcp", "node_modules", "@gasboost", "app", "package.json");
  const { version: appVersion } = JSON.parse(readFileSync(appManifest, "utf8"));
  // Use the packed workspace Tool package and the published App version under test.
  writeFileSync(join(scratch, "package.json"), JSON.stringify({
    private: true,
    pnpm: { overrides: { "@gasboost/tool": `file:${tarballs[0]}` } },
  }));
  run("pnpm", [
    "add", ...tarballs, `@gasboost/app@${appVersion}`,
    "@gasboost/gemini@0.1.0", "@gasboost/openai@0.1.0", "@types/google-apps-script@2.0.13",
  ]);
  run("node", ["-e", `
    const assert = require("node:assert/strict");
    const tool = require("@gasboost/tool");
    const { AppsScriptAgent } = require("@gasboost/agent");
    const { AppsScript } = require("@gasboost/app");
    const { McpServer } = require("@gasboost/mcp");
    globalThis.ContentService = {
      MimeType: { JSON: "json" },
      createTextOutput: (body) => ({ setMimeType: () => JSON.parse(body) }),
    };
    const mcp = new McpServer({ name: "packed", version: "1" }).tool("echo", {
      description: "Echo",
      inputSchema: { type: "object", required: ["value"], properties: { value: { type: "string" } } },
      handler: ({ value }) => ({ value }),
    });
    const app = new AppsScript().post((request, context) => mcp.handle(request, context));
    const response = app.callPost({ parameter: {}, parameters: {}, postData: { contents: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { value: "ok" } },
    }) } });
    assert.deepEqual(response.result.structuredContent, { value: "ok" });
    const tools = tool.toolDefine({ echo: { description: "Echo", handler: ({ value }) => value, parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } } });
    let requests = 0;
    const agent = new AppsScriptAgent({ tools, llm: { provider: "openai", model: "gpt-5", responses: { create(request) {
      if (++requests === 1) return { id: "r1", output: [{ type: "function_call", call_id: "c1", name: "echo", arguments: '{"value":"ok"}' }] };
      assert.equal(request.previous_response_id, "r1");
      assert.equal(request.input[0].output, "ok");
      return { id: "r2", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] };
    } } } });
    agent.run("Echo").then(result => { assert.equal(result.output, "ok"); assert.equal(result.calls[0].status, "success"); }).catch(error => { console.error(error); process.exitCode = 1; });
  `]);
  writeFileSync(join(scratch, "consumer.ts"), `
import { AppsScriptAgent } from "@gasboost/agent";
import { AppsScript } from "@gasboost/app";
import { McpServer } from "@gasboost/mcp";
import { toolDefine } from "@gasboost/tool";
import { Gemini } from "@gasboost/gemini";
import { OpenAI } from "@gasboost/openai";
const tools = toolDefine({ echo: { description: "Echo", handler: (input: { value: string }) => input.value, parameters: { type: "object", required: ["value"], properties: { value: { type: "string" } } } } });
new AppsScriptAgent({ tools, llm: { provider: "gemini", model: "gemini-3.8-flash", interactions: new Gemini({ apiKey: "test" }).interactions } });
new AppsScriptAgent({ tools, llm: { provider: "openai", model: "gpt-5", responses: new OpenAI({ apiKey: "test" }).responses } });
const mcp = new McpServer({ name: "packed", version: "1" }).tool("echo", {
  description: "Echo", inputSchema: { type: "object" }, handler: (input: { value: string }) => input.value,
});
new AppsScript().post((request, context) => mcp.handle(request, context));
`);
  run(join(root, "node_modules", ".bin", "tsc"), ["--noEmit", "--strict", "--target", "ES2022", "--lib", "ES2022", "--module", "NodeNext", "--moduleResolution", "NodeNext", "--types", "google-apps-script", "consumer.ts"]);
  console.log("All packed packages passed runtime and consumer type checks.");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
