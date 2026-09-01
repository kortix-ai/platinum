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
 * A REAL MODEL. Which providers are compiled in is a BUILD CHOICE, not code:
 * the bare specifier "agent-providers" is aliased by build.mjs to
 * providers.slim.js (the default) or providers.all.js, from `model.providers`
 * in agent.config.json.
 *
 * The first version of this file hand-rolled an Anthropic client over fetch, on
 * the assumption that pi-ai's providers pull node builtins the way
 * pi-coding-agent does. That assumption was wrong and worth checking: 10 of
 * pi-ai's 11 streaming APIs bundle for a worker target with ZERO unresolved
 * imports (only bedrock-converse-stream fails, on the AWS SDK), and so does the
 * whole 40-provider catalogue.
 *
 * So no provider code lives here at all — pi's own records carry `streamSimple`.
 */
// A BARE specifier, not a relative path: esbuild's `alias` only rewrites bare
// names, and the whole point is that build.mjs swaps this for providers.slim.js
// or providers.all.js. There is no package by this name — resolution is the
// alias, so a build without it fails loudly instead of silently picking one.
export { listProviders as supportedProviders } from "agent-providers";
import { lookupModel, streamFor } from "agent-providers";

export const resolveModel = (cfg) => lookupModel(cfg);
export const providerStream = (provider) => streamFor(provider);
