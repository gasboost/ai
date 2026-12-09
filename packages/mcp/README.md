# @gasboost/mcp

Google Apps Script の `doPost` で、同期 Tool を MCP クライアントに公開します。Tool の Handler は共通の UseCase を呼び出せます。公開する Tool は `McpServer` に明示的に登録します。

## 準備

- GAS の V8 ランタイムと、`@gasboost/app` 5.6.0 以上の 5.x が必要です。5.6.0 では `AppsScriptRouter`、`AppsScriptMiddlewareChain`、型ユーティリティが公開されています。 [app#88](https://github.com/gasboost/app/pull/88)
- 型からのスキーマ生成は [dev#82](https://github.com/gasboost/dev/issues/82) の `@gasboost/vite` の `mcp()` が担当します。そのプラグインが利用可能になったら `plugins` に追加します。ランタイムを単独でテストするときは生成済みスキーマを fixture として渡せます。

```ts
import { defineConfig } from "vite";
import { mcp } from "@gasboost/vite";

export default defineConfig({ plugins: [mcp()] });
```

## Tool の登録と認証

業務データを扱う公開エンドポイントでは、外側の Middleware で認証を設定してください。例ではルートで `@gasboost/auth-app` の PAT 認証を行い、Tool 単位で認可します。PAT は `/exec?path=mcp&pat=<PAT>` のように渡します。接続 URL を共有・記録する際は PAT を含めないでください。認証失敗時の HTTP 応答は App 側で扱います。

```ts
import { AppsScript, AppsScriptRouter, type AppsScriptPostRequest } from "@gasboost/app";
import { authorization, patAuthentication, type AuthState } from "@gasboost/auth-app";
import { McpServer } from "@gasboost/mcp";

// auth、access、createEmployee はアプリ側で初期化したサービスです。
const mcp = new McpServer<AuthState>({ name: "workflow", version: "1.0.0" })
  .tool("createEmployee", {
    description: "社員を登録する",
    middlewares: [authorization(access, { employee: ["create"] })],
    handler: (input: { name: string }, context) =>
      createEmployee.execute(input, context.state.get("principal").userId),
  });

const router = new AppsScriptRouter<AppsScriptPostRequest>()
  .route("mcp", (request, context) => mcp.handle(request, context), [patAuthentication(auth)]);

const app = new AppsScript().post((request, context) => {
  const paths = request.queries("path");
  return router.dispatch(paths?.length === 1 ? paths[0] : undefined, request, context);
});

export const doPost = (event: GoogleAppsScript.Events.DoPost) => app.callPost(event);
```

`server.tools({ name: definition, ... })` で一括登録できます。インラインで Middleware 付きの Tool と Middleware なしの Tool を混在させる場合は、後者に `middlewares: []` を指定すると Tool ごとに Context の型が推論されます。定義を別の場所に置くときは `mcpToolDefine({ name: definition })` で型を保持できます。その場合は Handler の引数型を定義側で指定します。

`tools/list` は登録済みの Tool をすべて公開します。Tool Middleware は `tools/call` の入力検証後に実行され、外側の Context と State を共有します。型の保証は Tool ごとに独立します。

## スキーマと戻り値

スキーマ注入の契約は Tool 定義直下の `inputSchema` と `outputSchema` です。ルートの `type` は `"object"` です。`inputSchema` は必須で、Handler の第1引数を表します。`outputSchema` は構造化出力に対応するオブジェクト結果に指定します。配列、プリミティブ、`void` には指定しません。第2引数の Context は生成対象外です。

ランタイムは JSON Schema Draft 2020-12 を `json-schema-library` で検証します。文書内の `$defs` / `$ref` を利用できます。外部スキーマの取得と `format` の強制は行いません。業務ルールの検証は Handler が呼ぶ UseCase や Domain に置きます。

| Handler の同期戻り値 | MCP レスポンス |
| --- | --- |
| 文字列 | 文字列をそのままテキストにする |
| 数値、真偽値、`null`、配列 | JSON をテキストにする |
| JSON オブジェクト | JSON をテキストにし、対応版では `structuredContent` も返す |
| `void`、`undefined` | 空の `content` |

入力スキーマ違反や Tool 実行中の例外は `isError: true` を返します。個別登録、一括登録、`mcpToolDefine()` の Handler は型上も `JsonValue | void` を返す必要があります。出力スキーマ違反や JSON に変換できない結果は JSON-RPC の内部エラーです。例外詳細は既定で伏せます。`onError(error, toolName)` を指定する場合は、固定の公開メッセージなど、秘密値やスタックを含まない文字列だけを返してください。

## 対応プロトコルと GAS の制約

`initialize`、`ping`、`tools/list`、`tools/call` と `notifications/initialized` に対応します。通知は空ボディを返します。

GAS の POST イベントから `MCP-Protocol-Version` ヘッダーを取得できません。このため、接続 URL でリクエストごとの互換モードを決めます。セッションは発行せず、`initialize` の結果も保持しません。

- `mcpVersion` の指定がない URL では、`initialize` は `2025-11-25` または `2025-06-18` を受け入れます。旧版や未対応版が提示された場合は `2025-11-25` を返し、後続リクエストでは `outputSchema` と `structuredContent` を有効にします。
- `mcpVersion=2025-03-26` を指定した URL では、`initialize` は `2025-03-26` を返します。同じ URL での `tools/list` は `outputSchema` を省き、`tools/call` は出力検証後に JSON オブジェクトをテキストだけで返します。
- `mcpVersion=2025-06-18` または `mcpVersion=2025-11-25` を指定すると、`initialize` の応答バージョンを固定し、構造化出力を有効にします。

`mcpVersion` 未指定時の動作は、バージョン不明時に `2025-03-26` を想定する公式の HTTP フォールバックと異なります。 [MCP ライフサイクル](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) · [MCP トランスポート](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) · [構造化出力](https://modelcontextprotocol.io/specification/2025-06-18/server/tools#structured-content)

同期 POST で JSON-RPC メッセージを1件受け取ります。GET、SSE、バッチ、任意の HTTP ヘッダーの読み書き、ステータス指定は提供しません。通知の HTTP 202 や `Origin` 検証など、公式の Streamable HTTP の要件を GAS の `TextOutput` だけでは満たせません。Content Service が返すリダイレクトにクライアントが追従できるかは、必要に応じて接続先で確認してください。 [Apps Script Content Service](https://developers.google.com/apps-script/guides/content)
