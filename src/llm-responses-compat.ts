/**
 * llm-responses-compat.ts — OpenAI Responses 协议流式事件兼容修补
 * ============================================================
 * 背景（真实事故）：部分 OpenAI 兼容网关（实测 opencode 的 deepseek reasoning 模型）
 * 在 responses 流里返回的 reasoning item 不带 `summary` 字段。@langchain/openai 的
 * 转换器 `convertReasoningSummaryToResponsesReasoningItem` 直接对 `reasoning.summary`
 * 调 `.map()`，于是整条流抛
 *   TypeError: Cannot read properties of undefined (reading 'map')
 * 而且 ChatOpenAIResponses 的 `_generate` 内部也用流式实现 —— 非流式调用同样会崩。
 * 结果：需求分析（analyze）与结果反思（review）节点静默失败，用户只看到助手在正文里
 * 追问（澄清卡不出现），聊天流底部偶尔冒出这句英文错误。
 *
 * 立场：这是网关兼容性问题，不该逼用户改协议或改网关。在 fetch 边界把缺失字段补全，
 * 其余事件逐字节原样透传；修补只作用于 `data:` 行里确实带 reasoning item 的事件，
 * 解析失败一律原样放行，绝不吞内容、不改顺序、不加缓冲延迟（按行切分即转即发）。
 */

/**
 * 在事件对象里深度修补 Responses item 的可选数组字段。
 *
 * 实测崩点（@langchain/openai dist/converters/responses.js:396）：
 *   `item.content.flatMap((part) => ... part.annotations.map(...))`
 * —— 部分兼容网关的 `output_text` part 不带 `annotations`，undefined.map 直接抛
 * TypeError。另一个同类字段是 reasoning item 的 `summary`。两者都是「协议允许省略、
 * LangChain 却假定存在」的数组，这里统一补成空数组；其余结构不动。
 *
 * 必须深遍历：这些 item 会出现在 event.item、event.response.output、
 * event.content_part 等多个位置（只认顶层会漏修，第一次修补就没生效）。
 */
function patchResponsesCompatItems(node: unknown, depth = 0): boolean {
  if (depth > 8 || !node || typeof node !== "object") return false;
  let changed = false;
  const record = node as Record<string, unknown>;
  if (record.type === "reasoning" && !Array.isArray(record.summary)) {
    record.summary = [];
    changed = true;
  }
  // output_text 的 annotations：网关省略时 LangChain 会 annotations.map 崩
  if (record.type === "output_text" && !Array.isArray(record.annotations)) {
    record.annotations = [];
    changed = true;
  }
  for (const value of Object.values(record)) {
    if (Array.isArray(value)) {
      for (const item of value) changed = patchResponsesCompatItems(item, depth + 1) || changed;
    } else if (value && typeof value === "object") {
      changed = patchResponsesCompatItems(value, depth + 1) || changed;
    }
  }
  return changed;
}

/** 单个 SSE 行是否需要修补；不需要修补时原样返回。 */
export function patchResponsesSseLine(line: string): string {
  const trimmed = line.replace(/\r?\n$/, "");
  if (!trimmed.startsWith("data:")) return line;
  const payload = trimmed.slice(5).trimStart();
  // 快速跳过：只解析可能含 reasoning / output_text item 的事件，避免全量 JSON.parse
  if (!payload.includes("reasoning") && !payload.includes("output_text")) return line;
  let event: unknown;
  try {
    event = JSON.parse(payload);
  } catch {
    return line;
  }
  if (!patchResponsesCompatItems(event)) return line;
  return `data: ${JSON.stringify(event)}\n`;
}

/**
 * 把响应的 SSE 体按行切分后逐行修补。
 * 必须做行缓冲：一个 `data:` 行可能被拆到多个网络分片里，逐分片解析会漏修。
 */
export function createResponsesSseFixer(): TransformStream<string, string> {
  let buffer = "";
  return new TransformStream<string, string>({
    transform(chunk, controller) {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index + 1);
        buffer = buffer.slice(index + 1);
        controller.enqueue(patchResponsesSseLine(line));
        index = buffer.indexOf("\n");
      }
    },
    flush(controller) {
      if (buffer) controller.enqueue(patchResponsesSseLine(buffer));
      buffer = "";
    },
  });
}

/**
 * 包装 fetch：仅对 `text/event-stream` 且响应成功的请求做修补，其余原样返回。
 * 注意 headers 要原样带过去（含 content-type: text/event-stream），否则上层会当成
 * 普通 JSON 响应解析。
 */
export function createResponsesCompatFetch(fetchImpl: typeof fetch | undefined): typeof fetch {
  const doFetch = fetchImpl ?? globalThis.fetch;
  return async (input, init) => {
    const response = await doFetch(input, init);
    const contentType = response.headers.get("content-type") ?? "";
    if (!response.ok || !response.body || !contentType.includes("text/event-stream")) return response;
    const patched = response.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(createResponsesSseFixer())
      .pipeThrough(new TextEncoderStream());
    return new Response(patched, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
