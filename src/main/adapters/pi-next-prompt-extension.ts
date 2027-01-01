/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Pi "suggest next prompt" extension.
 *
 * Pi has no built-in next-prompt prediction, so 20x ships a tiny extension that
 * Pi loads (only when the Labs setting is on). After a run settles it asks the
 * session's own model for the user's likely next message and reports it through
 * a widget keyed `20x-next-prompt`. In RPC mode that arrives on stdout as an
 * `extension_ui_request`, which pi-adapter turns into a suggestion event.
 *
 * Every suggestion is an extra full model request on the user's own provider,
 * cached only if that provider caches the prompt prefix.
 *
 */

/** Env var holding the path of the live on/off flag file. */
export const PI_NEXT_PROMPT_FLAG_ENV = 'TWENTYX_NEXT_PROMPT_FLAG'

/** Pi widget/status key the adapter listens for. */
export const PI_NEXT_PROMPT_KEY = '20x-next-prompt'

export const PI_NEXT_PROMPT_TEXT =
  'Predict the next message the user is most likely to send in this conversation. Always give your single best guess, even if unsure. Reply with only that message, written as the user would type it, in under 20 words. Do not use tools.'

/**
 * First Pi release with everything the extension needs: `agent_settled` with
 * the `aborted` flag (1.1.0) on top of `ctx.modelRegistry` model calls
 * (`stream`/`streamSimple` since 0.86.0, `complete` in current releases).
 */
export const PI_MIN_SUGGESTION_VERSION = [1, 1, 0] as const

/**
 * Source of the extension file Pi loads. It is plain JavaScript in a string, not
 * a serialised function: bundlers inject helpers (`__name`) into compiled
 * functions that would not exist inside Pi's process.
 */
export const PI_NEXT_PROMPT_EXTENSION_SOURCE = `\
const KEY = ${JSON.stringify(PI_NEXT_PROMPT_KEY)};
const PROMPT = ${JSON.stringify(PI_NEXT_PROMPT_TEXT)};
const TIMEOUT_MS = 15000;
const MAX_SUGGESTION_CHARS = 300;

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\\n");
}

export default function nextPrompt(pi) {
  let runSeq = 0;
  let inflight = null;

  // The live switch: the adapter keeps this file in step with the Labs setting,
  // so turning the setting off stops the extra requests without a restart.
  async function isEnabled() {
    const flag = process.env.TWENTYX_NEXT_PROMPT_FLAG;
    if (!flag) return true;
    try {
      const fs = typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("node:fs") : await import("node:fs");
      return fs.existsSync(flag);
    } catch {
      return false;
    }
  }

  async function predict(ctx, seq, signal) {
    if (!(await isEnabled())) return;
    // Reuse the session's own prompt prefix so the provider's prompt cache hits:
    // same tools, same system prompt, the same messages untouched, and the
    // question appended last. Rewriting or trimming the history would make the
    // prediction a full-price request.
    const projection = ctx.sessionManager.buildSessionProjection();
    const messages = (projection && Array.isArray(projection.messages) ? projection.messages : []).filter(
      (message) => message && (message.role === "user" || message.role === "assistant" || message.role === "toolResult"),
    );
    if (!messages.some((message) => message.role === "assistant")) return;
    messages.push({ role: "user", content: [{ type: "text", text: PROMPT }], timestamp: Date.now() });

    let tools;
    try {
      const active = new Set(pi.getActiveTools());
      tools = pi
        .getAllTools()
        .filter((tool) => active.has(tool.name))
        .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
    } catch {
      tools = undefined;
    }
    const systemPrompt = typeof ctx.getSystemPrompt === "function" ? ctx.getSystemPrompt() : undefined;
    // Keep the session's own reasoning level: changing it can invalidate cached messages.
    const options = {
      reasoning: ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? ctx.thinkingLevel : undefined,
      maxTokens: 1024,
      sessionId: ctx.sessionManager.getSessionId(),
      signal,
    };
    const context = { systemPrompt, messages, tools };
    const registry = ctx.modelRegistry;
    const reply =
      typeof registry.complete === "function"
        ? await registry.complete(ctx.model, context, options)
        : await registry.streamSimple(ctx.model, context, options).result();

    if (!reply || reply.stopReason === "error" || reply.stopReason === "aborted") return;
    // The user started something new while we were predicting: it is stale.
    if (seq !== runSeq || signal.aborted) return;
    const suggestion = textOf(reply.content).trim().slice(0, MAX_SUGGESTION_CHARS);
    if (!suggestion) return;
    ctx.ui.setWidget(KEY, [suggestion]);
  }

  pi.on("agent_start", () => {
    runSeq++;
    // A new run makes any prediction still in flight stale: stop paying for it.
    if (inflight) inflight.abort();
  });

  // Pi waits for every agent_settled handler before it reports the run as
  // settled, so this must return at once: the model call runs in the background.
  pi.on("agent_settled", (event, ctx) => {
    try {
      if (!event || event.aborted === true) return;
      if (!ctx || !ctx.model || !ctx.modelRegistry || !ctx.ui || !ctx.sessionManager) return;
      const seq = runSeq;
      if (inflight) inflight.abort();
      const controller = new AbortController();
      inflight = controller;
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      void (async () => {
        try {
          await predict(ctx, seq, controller.signal);
        } catch {
          // A suggestion must never affect the session.
        } finally {
          clearTimeout(timer);
          if (inflight === controller) inflight = null;
        }
      })();
    } catch {
      // A suggestion must never affect the session.
    }
  });
}
`

/**
 * Builds the extension's default export from its own source, so tests exercise
 * exactly what Pi will load.
 */
export function loadNextPromptExtension(): (pi: {
  on: (event: string, handler: (event: any, ctx: any) => unknown) => void
}) => void {
  const body = PI_NEXT_PROMPT_EXTENSION_SOURCE.replace('export default function', 'return function')
  return new Function(body)()
}

/** Compares a Pi `--version` output against the minimum suggestion version. */
export function piSupportsSuggestions(versionOutput: string | null | undefined): boolean {
  const match = (versionOutput ?? '').match(/(\d+)\.(\d+)\.(\d+)/)
  if (!match) return false
  const installed = match.slice(1, 4).map(Number)
  for (let i = 0; i < 3; i++) {
    if (installed[i] > PI_MIN_SUGGESTION_VERSION[i]) return true
    if (installed[i] < PI_MIN_SUGGESTION_VERSION[i]) return false
  }
  return true
}
