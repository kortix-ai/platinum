// THE MODEL — injectable, because the interesting part of this system is not the
// model and a test that needs an API key is a test that does not run in CI.
//
// pi's Agent takes a `streamFn`. Anything that returns an AssistantMessageEventStream
// is a model, so:
//
//   scriptedStream  a fixed sequence of turns. Deterministic, offline, free —
//                   and it exercises the ENTIRE machinery that is actually ours:
//                   the tool call, the daemon round trip, the op ledger, the
//                   SQLite persistence, the resume.
//   anthropicStream a real model, used when ANTHROPIC_API_KEY is present.
//
// The scripted one is the default on purpose. What we are proving here is that a
// durable agent loop runs inside a V8 isolate with no filesystem; whether a real
// model chooses a good command is a different question with a different bill.
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const EMPTY_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalCost: 0 };

function baseMessage(model) {
  return {
    role: "assistant",
    content: [],
    api: "anthropic-messages",
    provider: "scripted",
    model: model?.id ?? "scripted",
    usage: { ...EMPTY_USAGE },
    stopReason: "stop",
  };
}

/**
 * Build a streamFn from a list of turns. Each turn is either
 *   { text: "..." }                              → a plain assistant reply
 *   { tool: "bash", args: { command: "..." } }   → one tool call
 *
 * Turns are consumed in order, one per model round trip. When the script runs
 * out it replies with a fixed closing line, so the loop always terminates rather
 * than spinning — a scripted model that never stops is an infinite bill in the
 * shape of a test.
 */
export function scriptedStream(turns) {
  let i = 0;
  return async (model, _context, _options) => {
    const stream = createAssistantMessageEventStream();
    const turn = turns[i++] ?? { text: "done" };
    const msg = baseMessage(model);

    // Emitted asynchronously: the agent loop subscribes to the stream after this
    // function returns, and pushing everything synchronously would race that.
    queueMicrotask(() => {
      stream.push({ type: "start", partial: msg });
      if (turn.tool) {
        const call = {
          type: "toolCall",
          // Stable per (session, turn index) so a REPLAYED script produces the
          // same op ids — which is exactly the condition the daemon's
          // idempotency cache exists to handle.
          id: turn.id ?? `call_${i}`,
          name: turn.tool,
          arguments: turn.args ?? {},
        };
        msg.content.push(call);
        msg.stopReason = "toolUse";
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: msg });
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: msg });
      } else {
        const text = { type: "text", text: turn.text ?? "" };
        msg.content.push(text);
        msg.stopReason = "stop";
        stream.push({ type: "text_start", contentIndex: 0, partial: msg });
        stream.push({ type: "text_delta", contentIndex: 0, delta: text.text, partial: msg });
        stream.push({ type: "text_end", contentIndex: 0, content: text.text, partial: msg });
      }
      stream.push({ type: "done", reason: msg.stopReason, message: msg });
      stream.end(msg);
    });

    return stream;
  };
}

/**
 * A real model, over plain fetch — no SDK, because the Anthropic SDK pulls node
 * builtins and this has to bundle for a V8 isolate.
 *
 * Non-streaming: it asks for the whole message, then replays it into the stream
 * as start → content → done. The agent loop cannot tell the difference, and a
 * cell that hibernates between turns gains nothing from token-by-token delivery
 * to a caller that is not watching.
 */
export function anthropicStream(apiKey, modelId = "claude-sonnet-5") {
  return async (model, context, _options) => {
    const stream = createAssistantMessageEventStream();
    const body = {
      model: modelId,
      max_tokens: 4096,
      system: context.systemPrompt,
      messages: context.messages,
      tools: (context.tools ?? []).map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      })),
    };
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const out = await res.json();
    const msg = baseMessage(model);
    msg.provider = "anthropic";
    msg.model = modelId;

    queueMicrotask(() => {
      stream.push({ type: "start", partial: msg });
      if (!res.ok) {
        msg.stopReason = "error";
        msg.errorMessage = JSON.stringify(out);
        stream.push({ type: "error", reason: "error", message: msg });
        stream.end(msg);
        return;
      }
      let idx = 0;
      for (const block of out.content ?? []) {
        if (block.type === "text") {
          const c = { type: "text", text: block.text };
          msg.content.push(c);
          stream.push({ type: "text_start", contentIndex: idx, partial: msg });
          stream.push({ type: "text_end", contentIndex: idx, content: block.text, partial: msg });
        } else if (block.type === "tool_use") {
          const c = { type: "toolCall", id: block.id, name: block.name, arguments: block.input ?? {} };
          msg.content.push(c);
          stream.push({ type: "toolcall_start", contentIndex: idx, partial: msg });
          stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: c, partial: msg });
        }
        idx++;
      }
      msg.usage = {
        ...EMPTY_USAGE,
        input: out.usage?.input_tokens ?? 0,
        output: out.usage?.output_tokens ?? 0,
      };
      msg.stopReason = out.stop_reason === "tool_use" ? "toolUse" : "stop";
      stream.push({ type: "done", reason: msg.stopReason, message: msg });
      stream.end(msg);
    });

    return stream;
  };
}
