# A2UI tool metadata

A tool describes its output so a client can choose a native component. The receiving client owns its components, permissions and actions. It can always display the existing text.

## Register a tool

1. Add its name to the Desktop or Web tool names and register the tool as usual.
2. Set an explicit entry in [desktop/presentation.ts](../src/tools/desktop/presentation.ts) or [web/presentation.ts](../src/tools/web/presentation.ts). This applies to dynamically loaded tools too.
3. Pick a semantic key from [utterance.ts](../src/tools/utterance.ts). For example, use `textResult('worksheet')` for a worksheet operation or `tableResult` for tabular data. Never supply SVG, HTML or an asset URL.
4. Verify the definition and actual result separately. Some clients see only result metadata. Registration must preserve existing app metadata and loading hints.

For example, a data query advertises this definition fragment.

```json
{
  "_meta": {
    "iconKey": "dataTable",
    "utterance": { "defaultKind": "result", "bodyTypes": ["table"] }
  }
}
```

## Return a rich result

Use `withUtterance` on a successful result. Keep the text, receipt fields and `nextAction`. The registration wrapper adds `_meta.iconKey` to the result. Keep private metadata out of the body.

```json
{
  "content": [{"type": "text", "text": "West had 12 orders."}],
  "_meta": {"iconKey": "dataTable"},
  "structuredContent": {
    "utterance": {
      "kind": "result",
      "body": {"type": "table", "columns": ["Region", "Orders"], "rows": [["West", "12"]]}
    }
  }
}
```

Use `result` for evidence, `delivery` for a durable artifact, `question` for missing information and `proposal` for a suggested decision. A question can have no choices or two to six unique choices. Only the client can ask for permission or record a grant. Tool data never grants access or triggers a command.

## Verify

Run `scripts/agent-check`. Add a tool test for the receipt, text and rich body, then check list and call behavior in the relevant server test. Include empty output, errors, unsupported bodies and dynamic registration where applicable. The exhaustive maps and registration tests must reject missing classifications.
