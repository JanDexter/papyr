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

/** Browser fetch failed before the server returned a response. */
export class LocalAiTransportError extends Error {}

/** `http://host:8080`, `http://host:8080/` and `http://host:8080/v1` all
 * mean the same server. */
export function localChatUrl(endpoint: string): string {
  const base = endpoint.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  return `${base}/v1/chat/completions`;
}

export function chatBody(prompt: string, model: string, maxTokens = 2048, stream = false) {
  return {
    model: model.trim() || DEFAULT_LOCAL_MODEL,
    messages: [{ role: 'user', content: prompt }],
    stream,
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

/**
 * Streams OpenAI-compatible SSE chunks (`data: {"choices":[{"delta":{"content":"..."}}]}`),
 * falling back to non-streaming JSON when the server answers with `application/json`.
 */
export async function localChatCompletionStream(
  endpoint: string,
  model: string,
  prompt: string,
  onToken: (token: string) => void,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const url = localChatUrl(endpoint);
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody(prompt, model, 2048, true)),
      signal,
    });
  } catch (err) {
    if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err;
    throw new LocalAiTransportError(
      `Could not reach the local AI at ${url}. Check that it is running. From a browser, the `
      + 'server must also allow this page\'s origin (for Ollama, set OLLAMA_ORIGINS).',
    );
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`The local AI returned ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
  }

  const contentType = res.headers?.get('content-type')?.toLowerCase() ?? '';
  if (contentType.includes('application/json') || !res.body) {
    const text = parseChatResponse(await res.json());
    if (text) onToken(text);
    return text;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';
  let sawDone = false;

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      sawDone = true;
      return;
    }
    let parsed: {
      error?: string | { message?: unknown };
      choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown } }>;
    } | null;
    try {
      parsed = JSON.parse(payload);
    } catch {
      // Ignore malformed JSON frames, but preserve server and callback errors.
      return;
    }
    if (parsed?.error) {
      const detail = typeof parsed.error === 'string' ? parsed.error : parsed.error.message;
      throw new Error(`The local AI returned an error${typeof detail === 'string' ? `: ${detail}` : '.'}`);
    }
    const token = parsed?.choices?.[0]?.delta?.content ?? parsed?.choices?.[0]?.message?.content;
    if (typeof token === 'string' && token.length > 0) {
      full += token;
      onToken(token);
    }
  };

  let cancellation: Promise<void> | undefined;
  const cancelReader = () => cancellation ??= reader.cancel().catch(() => {});
  const onAbort = () => { void cancelReader(); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    signal?.throwIfAborted();
    while (!sawDone) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        processLine(line);
        signal?.throwIfAborted();
        if (sawDone) break;
      }
    }
    if (!sawDone && buffer.trim()) {
      processLine(buffer + decoder.decode());
    }
    return full;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await cancelReader();
    reader.releaseLock();
  }
}
