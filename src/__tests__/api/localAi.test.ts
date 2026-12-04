import { describe, it, expect, vi } from 'vitest';
import { chatBody, localChatCompletion, localChatUrl, parseChatResponse } from '../../api/localAi';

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
});
