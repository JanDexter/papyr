import { describe, it, expect, vi } from 'vitest';
import { chatBody, localChatCompletion, localChatCompletionStream, localChatUrl, parseChatResponse } from '../../api/localAi';

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));

describe('desktop local AI fallback', () => {
  const params = { prompt: 'q', mode: 'local' as const, endpoint: 'http://x:1', apiKey: '', provider: 'openai' as const, model: 'm' };

  it('uses the native command when browser fetch cannot reach the server', async () => {
    const { tauriApi } = await import('../../api/tauri');
    const { invoke } = await import('@tauri-apps/api/core');
    vi.mocked(invoke).mockResolvedValueOnce('native answer');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    try {
      const onToken = vi.fn();
      await expect(tauriApi.aiCompleteStream!(params, onToken)).resolves.toBe('native answer');
      expect(invoke).toHaveBeenCalledWith('ai_complete', params);
      expect(onToken).toHaveBeenCalledWith('native answer');
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    ['HTTP failure', () => new Response('not found', { status: 404 }), /404/],
    ['SSE error', () => new Response('data: {"error":{"message":"model unloaded"}}\n\n', { headers: { 'Content-Type': 'text/event-stream' } }), /model unloaded/],
    ['protocol error', () => new Response('{}', { headers: { 'Content-Type': 'application/json' } }), /OpenAI chat format/],
  ] as const)('does not invoke the native command after a %s', async (_name, response, error) => {
    const { tauriApi } = await import('../../api/tauri');
    const { invoke } = await import('@tauri-apps/api/core');
    vi.mocked(invoke).mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => response()));
    try {
      await expect(tauriApi.aiCompleteStream!(params, vi.fn())).rejects.toThrow(error);
      expect(invoke).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('web build routing (#92)', () => {
  it('sends local mode to the local server, not the hosted Worker', async () => {
    const { webApi } = await import('../../api/web');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'from local' } }] })));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const out = await webApi.aiComplete({
        prompt: 'q', mode: 'local', endpoint: 'http://127.0.0.1:8081', apiKey: '', provider: 'openai', model: 'qwen',
      });
      expect(out).toBe('from local');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe('http://127.0.0.1:8081/v1/chat/completions');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('local AI over the OpenAI-compatible API (#92)', () => {
  it('builds the chat URL from any spelling of the endpoint', () => {
    for (const e of ['http://localhost:8080', 'http://localhost:8080/', 'http://localhost:8080/v1', ' http://localhost:8080/v1/ ']) {
      expect(localChatUrl(e)).toBe('http://localhost:8080/v1/chat/completions');
    }
  });

  it('sends the prompt as one user message, and a default model when none is set', () => {
    expect(chatBody('hi', '')).toMatchObject({ model: 'llama3.2', stream: false, messages: [{ role: 'user', content: 'hi' }] });
    expect(chatBody('hi', 'qwen2.5:0.5b').model).toBe('qwen2.5:0.5b');
  });

  it('returns the first choice and rejects anything else', () => {
    expect(parseChatResponse({ choices: [{ message: { content: 'ok' } }] })).toBe('ok');
    expect(() => parseChatResponse({ response: 'ollama native' })).toThrow(/OpenAI chat format/);
  });

  it('posts to the server and reports HTTP and network failures plainly', async () => {
    const ok = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'answer' } }] })));
    expect(await localChatCompletion('http://x:1', 'm', 'q', ok as unknown as typeof fetch)).toBe('answer');
    expect(ok).toHaveBeenCalledWith('http://x:1/v1/chat/completions', expect.objectContaining({ method: 'POST' }));

    const bad = vi.fn(async () => new Response('model not found', { status: 404 }));
    await expect(localChatCompletion('http://x:1', 'm', 'q', bad as unknown as typeof fetch)).rejects.toThrow(/404: model not found/);

    const down = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    await expect(localChatCompletion('http://x:1', 'm', 'q', down as unknown as typeof fetch)).rejects.toThrow(/Could not reach the local AI/);
  });

  it('streams SSE tokens incrementally and stops on [DONE]', async () => {
    const encoder = new TextEncoder();
    const sse = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"world"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    const fetchMock = vi.fn(async () => new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));

    const tokens: string[] = [];
    const full = await localChatCompletionStream(
      'http://127.0.0.1:8080',
      'qwen',
      'hi',
      (t) => tokens.push(t),
      undefined,
      fetchMock as unknown as typeof fetch,
    );
    expect(tokens).toEqual(['Hello ', 'world']);
    expect(full).toBe('Hello world');
  });

  it('falls back to JSON response when stream endpoint returns application/json', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ choices: [{ message: { content: 'non-streamed answer' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    const tokens: string[] = [];
    const full = await localChatCompletionStream(
      'http://127.0.0.1:8080',
      'm',
      'q',
      (t) => tokens.push(t),
      undefined,
      fetchMock as unknown as typeof fetch,
    );
    expect(tokens).toEqual(['non-streamed answer']);
    expect(full).toBe('non-streamed answer');
  });

  it('propagates AbortError cleanly during streaming', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });
    await expect(localChatCompletionStream(
      'http://127.0.0.1:8080',
      'm',
      'q',
      () => {},
      controller.signal,
      fetchMock as unknown as typeof fetch,
    )).rejects.toThrow(/Aborted/);
  });

  it('cancels a pending body read on abort and releases its lock', async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    const stream = new ReadableStream<Uint8Array>({ pull: started, cancel });
    const fetchMock = vi.fn(async () => new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream' },
    }));
    const completion = localChatCompletionStream('http://x:1', 'm', 'q', () => {}, controller.signal, fetchMock);
    const rejected = expect(completion).rejects.toMatchObject({ name: 'AbortError' });
    await reading;
    controller.abort();
    await rejected;
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it.each(['server', 'callback'])('cancels and unlocks the response after a %s error', async (source) => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(source === 'server'
          ? 'data: {"error":{"message":"model unloaded"}}\n\n'
          : 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'));
      },
      cancel,
    });
    const fetchMock = vi.fn(async () => new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream' },
    }));
    const onToken = () => { throw new Error('callback failed'); };
    await expect(localChatCompletionStream('http://x:1', 'm', 'q', onToken, undefined, fetchMock))
      .rejects.toThrow(source === 'server' ? 'model unloaded' : 'callback failed');
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });
});
