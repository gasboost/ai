import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

it("runs a Vite-built Apps Script POST bundle with materialized schemas and GAS-only globals", async () => {
  const { build } = await import("vite");
  const result = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      target: "es2020",
      write: false,
      lib: { entry: resolve("src/gas-post.fixture.ts"), name: "GasMcpTest", formats: ["iife"] },
    },
  });
  const output = Array.isArray(result) && result.length === 1 ? result[0] : result;
  if (!("output" in output)) throw new Error("Expected one Vite output.");
  const bundle = output.output.find((entry) => entry.type === "chunk");
  if (!bundle) throw new Error("Expected a JavaScript bundle.");

  const sandbox = {
    ContentService: {
      MimeType: { JSON: "JSON" },
      createTextOutput: (body: string) => ({ setMimeType: () => body }),
    },
  };
  const doPost = runInNewContext(`${bundle.code}\nGasMcpTest.doPost;`, sandbox, {
    contextCodeGeneration: { strings: false, wasm: false },
  });
  const invoke = (amount: unknown) => JSON.parse(doPost({
    parameter: { path: "mcp" },
    parameters: { path: ["mcp"] },
    postData: { contents: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "double", arguments: { amount } },
    }) },
  }));

  expect(invoke(2).result.structuredContent).toEqual({ doubled: 4 });
  expect(invoke("2").result.isError).toBe(true);
});
