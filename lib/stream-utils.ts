import type { ChatApiFormat } from '@/lib/chat-config';
import { ChatContentParts, composeChatContentParts } from '@/lib/chat-thinking';
import { USER_ABORT_SENTINEL } from '@/lib/api';
import { isRecord, stringifyTextContent } from '@/lib/api-parsers';

export interface ChatStreamDelta {
  text: string;
  thinking: string;
}

export const CHAT_STREAM_EMIT_INTERVAL_MS = 16;

// An upstream (or hostile proxy chain) can send an event block with no '\n\n'
// terminator, or stream unbounded text — cap both so a misbehaving endpoint
// cannot exhaust server memory. Exceeding the text cap ends the stream with
// the accumulated reply rather than failing it.
export const CHAT_STREAM_MAX_BLOCK_BUFFER_CHARS = 8 * 1024 * 1024;
export const CHAT_STREAM_MAX_ACCUMULATED_CHARS = 2 * 1024 * 1024;

// Splits an SSE read buffer into complete event blocks. Emitters variously
// separate blocks with '\n\n', '\r\n\r\n' or lone '\r' pairs, so all CR
// variants normalize to '\n' before splitting on '\n\n'. A trailing '\r' is
// held back: it may be half of a '\r\n' split across two reads.
export function splitStreamEventBlocks(buffer: string): { blocks: string[]; rest: string } {
  const deferred = buffer.endsWith('\r') ? '\r' : '';
  const normalized = (deferred ? buffer.slice(0, -1) : buffer)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const parts = normalized.split('\n\n');
  const rest = (parts.pop() ?? '') + deferred;
  return { blocks: parts, rest };
}

export interface ChatStreamOptions {
  minEmitIntervalMs?: number;
}

export function getStreamEventError(evt: unknown, eventType: string): string | null {
  if (!isRecord(evt)) return eventType === 'error' ? '流式响应返回错误事件' : null;
  const isErrorEvent = Boolean(evt.error) || eventType === 'error' || evt.type === 'error';
  if (!isErrorEvent) return null;

  if (isRecord(evt.error)) {
    const message = typeof evt.error.message === 'string' ? evt.error.message : '';
    const type = typeof evt.error.type === 'string' ? evt.error.type : '';
    return message || type || '流式响应返回错误事件';
  }
  if (typeof evt.error === 'string' && evt.error.trim()) return evt.error;
  if (typeof evt.message === 'string' && evt.message.trim()) return evt.message;
  if (typeof evt.status === 'number') return `HTTP ${evt.status}`;
  return '流式响应返回错误事件';
}

export function extractOpenAIStreamDelta(evt: unknown): ChatStreamDelta {
  if (!isRecord(evt) || !Array.isArray(evt.choices)) return { text: '', thinking: '' };
  const choice = evt.choices[0];
  if (!isRecord(choice) || !isRecord(choice.delta)) return { text: '', thinking: '' };
  return {
    text: stringifyTextContent(choice.delta.content),
    thinking: stringifyTextContent(
      choice.delta.reasoning_content
      ?? choice.delta.reasoning
      ?? choice.delta.thinking
      ?? choice.delta.thoughts,
    ),
  };
}

export function extractClaudeStreamDelta(evt: unknown): ChatStreamDelta {
  if (!isRecord(evt) || evt.type !== 'content_block_delta' || !isRecord(evt.delta)) {
    return { text: '', thinking: '' };
  }
  if (evt.delta.type === 'text_delta') {
    return { text: typeof evt.delta.text === 'string' ? evt.delta.text : '', thinking: '' };
  }
  if (evt.delta.type === 'thinking_delta') {
    return { text: '', thinking: typeof evt.delta.thinking === 'string' ? evt.delta.thinking : '' };
  }
  return { text: '', thinking: '' };
}

export async function processChatStream(
  stream: ReadableStream<Uint8Array>,
  onDelta: (parts: ChatContentParts) => void,
  format: ChatApiFormat = 'openai',
  signal?: AbortSignal,
  options?: ChatStreamOptions,
): Promise<ChatContentParts> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullText = '';
  let thinkingText = '';
  let hasStructuredThinking = false;
  let structuredThinkingDone = true;
  const minEmitIntervalMs = Math.max(0, options?.minEmitIntervalMs ?? CHAT_STREAM_EMIT_INTERVAL_MS);
  let lastEmitAt = 0;
  let dirty = false;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let malformedEvents = 0;
  let streamEnded = false;

  const cancelReader = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', cancelReader, { once: true });

  // Compose parts lazily on actual throttled emission rather than every token
  // so long responses do not trigger O(N^2) regex scans across fullText.
  const emitLatest = () => {
    if (!dirty) return;
    dirty = false;
    lastEmitAt = Date.now();
    onDelta(composeChatContentParts(fullText, thinkingText, structuredThinkingDone));
  };

  const scheduleDelta = () => {
    dirty = true;
    if (minEmitIntervalMs <= 0) {
      emitLatest();
      return;
    }

    const now = Date.now();
    if (lastEmitAt === 0 || now - lastEmitAt >= minEmitIntervalMs) {
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      emitLatest();
      return;
    }

    if (!pendingTimer) {
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        emitLatest();
      }, minEmitIntervalMs - (now - lastEmitAt));
    }
  };

  const clearPendingTimer = () => {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  };

  const flushDelta = () => {
    clearPendingTimer();
    emitLatest();
  };

  const processBlock = (block: string): boolean => {
    let eventType = 'message';
    const dataLines: string[] = [];

    for (const line of block.split(/\r\n|\r|\n/)) {
      if (line.startsWith('event:')) {
        eventType = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        const value = line.slice(5);
        dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
      }
    }

    const data = dataLines.join('\n');
    const trimmedData = data.trim();
    if (trimmedData === '[DONE]' || eventType === 'message_stop') return true;
    if (!data) return false;

    try {
      const evt = JSON.parse(data);
      // Count CONSECUTIVE junk events: a proxy that injects occasional
      // non-JSON keep-alives (e.g. `data: pong`) must not accumulate toward
      // the failure threshold across an otherwise-healthy stream.
      malformedEvents = 0;
      const eventError = getStreamEventError(evt, eventType);
      if (eventError) throw new Error(eventError);
      if (format === 'claude' && isRecord(evt) && evt.type === 'message_stop') return true;

      const delta = format === 'claude'
        ? extractClaudeStreamDelta(evt)
        : extractOpenAIStreamDelta(evt);
      if (delta.thinking) {
        hasStructuredThinking = true;
        structuredThinkingDone = false;
        thinkingText += delta.thinking;
      }
      if (delta.text) {
        if (hasStructuredThinking) structuredThinkingDone = true;
        fullText += delta.text;
      }
      if (delta.text || delta.thinking) {
        scheduleDelta();
      }
      if (fullText.length >= CHAT_STREAM_MAX_ACCUMULATED_CHARS
        || thinkingText.length >= CHAT_STREAM_MAX_ACCUMULATED_CHARS) {
        console.warn('[chat-stream] accumulated output reached size cap; ending stream early');
        return true;
      }
    } catch (e) {
      if (e instanceof SyntaxError) {
        if (eventType === 'error') {
          throw new Error(`流式响应返回错误事件${data ? `：${data.slice(0, 200)}` : ''}`);
        }
        // A badly-behaved proxy can inject non-JSON data: lines — tolerate a
        // few, but a persistently malformed stream is not a healthy response.
        malformedEvents += 1;
        console.warn(`[chat-stream] dropped malformed SSE event: ${data.slice(0, 120)}`);
        if (malformedEvents >= 8) throw new Error('流式响应数据格式错误次数过多');
        return false;
      }
      if (e instanceof Error) throw e.message ? e : new Error('流式响应返回错误事件');
    }

    return false;
  };

  let completed = false;
  try {
    while (true) {
      if (signal?.aborted) {
        throw new Error(USER_ABORT_SENTINEL);
      }
      const { done, value } = await reader.read();
      if (signal?.aborted) throw new Error(USER_ABORT_SENTINEL);
      if (done) {
        streamEnded = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > CHAT_STREAM_MAX_BLOCK_BUFFER_CHARS) {
        throw new Error('流式响应数据格式错误');
      }

      const { blocks, rest } = splitStreamEventBlocks(buffer);
      buffer = rest;

      for (const block of blocks) {
        if (processBlock(block)) {
          completed = true;
          flushDelta();
          return composeChatContentParts(fullText, thinkingText, true);
        }
      }
    }

    const tail = decoder.decode();
    if (tail) buffer += tail;
    if (buffer.trim()) {
      processBlock(buffer);
    }
    completed = true;
    flushDelta();
    return composeChatContentParts(fullText, thinkingText, true);
  } finally {
    clearPendingTimer();
    if (!completed) dirty = false;
    signal?.removeEventListener('abort', cancelReader);
    if (!streamEnded) {
      await reader.cancel().catch(() => {});
    }
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}
