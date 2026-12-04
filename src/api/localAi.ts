/**
 * Local AI over the OpenAI-compatible chat API (#92).
 *
 * Local mode used to call Ollama's own `/api/generate` with the model fixed
 * as `llama3.2`, and only on desktop. The web build ignored local mode and
 * sent every prompt to the hosted Worker, so a self-hosted install had no
 * AI at all. `/v1/chat/completions` is served by Ollama, llama.cpp's
 * `llama-server` and LM Studio alike, so one client covers all three.
 * src-tauri/src/commands/ai.rs does the same on desktop.
 */

export const DEFAULT_LOCAL_MODEL = 'llama3.2';

/** `http://host:8080`, `http://host:8080/` and `http://host:8080/v1` all
 * mean the same server. */
export function localChatUrl(endpoint: string): string {
  const base = endpoint.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  return `${base}/v1/chat/completions`;
}

export function chatBody(prompt: string, model: string, maxTokens = 2048) {
  return {
    model: model.trim() || DEFAULT_LOCAL_MODEL,
    messages: [{ role: 'user', content: prompt }],
    stream: false,
    max_tokens: maxTokens,
  };
}

export function parseChatResponse(data: unknown): string {
  const content = (data as { choices?: Array<{ message?: { content?: unknown } }> })
    ?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new Error('The local AI answered, but not in the OpenAI chat format Papyr expects.');
  }
  return content;
}

export async function localChatCompletion(
  endpoint: string, model: string, prompt: string, fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const url = localChatUrl(endpoint);
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody(prompt, model)),
    });
  } catch {
    // A browser reports a CORS refusal exactly like an unreachable server.
    throw new Error(
      `Could not reach the local AI at ${url}. Check that it is running. From a browser, the `
      + 'server must also allow this page\'s origin (for Ollama, set OLLAMA_ORIGINS).',
    );
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`The local AI returned ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
  }
  return parseChatResponse(await res.json());
}
