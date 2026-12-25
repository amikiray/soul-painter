import { NextRequest, NextResponse } from 'next/server';
import { subscribeServerRunUpdates } from '@/lib/server-run-events';
import { toPublicServerRun, type ServerRunRecord, type ServerRunStatus } from '@/lib/server-runs';
import { assertRunAuthorized } from '@/lib/server-run-auth';
import { readServerRun } from '@/lib/server-run-store';
import { ensureServerRunStarted } from '@/lib/server-runner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const RUN_EVENT_POLL_INTERVAL_MS = 1000;
const RUN_EVENT_KEEPALIVE_INTERVAL_MS = 25_000;
// Each open stream runs a 1s poller + keepalive timer — cap the count so a
// client opening streams without reading cannot exhaust the process. Clients
// fall back to polling on failure, so 503 degrades gracefully.
const RUN_SSE_MAX = (() => {
  const value = Number(process.env.RUN_SSE_MAX);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 50;
})();

const sseState = ((globalThis as Record<string, unknown>).__soulPainterRunSseState ??= {
  activeEventStreams: 0,
}) as { activeEventStreams: number };

interface RouteParams {
  params: Promise<{ runId: string }>;
}

function isFinishedStatus(status: ServerRunStatus) {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

function serializeRun(run: ServerRunRecord) {
  return JSON.stringify(toPublicServerRun(run));
}

function encodeRunEvent(payload: string) {
  return `event: run\ndata: ${payload}\n\n`;
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  const { runId } = await params;
  const run = await readServerRun(runId);
  if (!run) return NextResponse.json({ error: '任务不存在' }, { status: 404 });
  if (!assertRunAuthorized(request, run)) return NextResponse.json({ error: '无权访问任务' }, { status: 404 });

  if (run.status === 'queued' || run.status === 'running') {
    void ensureServerRunStarted(run.id);
  }

  if (sseState.activeEventStreams >= RUN_SSE_MAX) {
    return NextResponse.json({ error: 'Too many open event streams' }, { status: 503 });
  }

  let closeStream = () => {};
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      if (request.signal.aborted) {
        try { controller.close(); } catch { /* already closed */ }
        return;
      }

      const encoder = new TextEncoder();
      sseState.activeEventStreams += 1;
      let closed = false;
      let unsubscribe = () => {};
      let keepaliveId: ReturnType<typeof setInterval> | null = null;
      let pollId: ReturnType<typeof setInterval> | null = null;
      let polling = false;
      let lastPayload = '';
      let lastUpdatedAt = 0;

      const close = () => {
        if (closed) return;
        closed = true;
        sseState.activeEventStreams = Math.max(0, sseState.activeEventStreams - 1);
        if (keepaliveId) clearInterval(keepaliveId);
        if (pollId) clearInterval(pollId);
        unsubscribe();
        request.signal.removeEventListener('abort', close);
        try { controller.close(); } catch { /* already closed */ }
      };

      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          close();
        }
      };

      const sendRun = (nextRun: ServerRunRecord) => {
        if (closed) return;
        // Ignore stale poll snapshots that resolved behind a newer push event
        // (except terminal transitions, which always win over active states).
        if (!isFinishedStatus(nextRun.status) && nextRun.updatedAt < lastUpdatedAt) return;
        lastUpdatedAt = Math.max(lastUpdatedAt, nextRun.updatedAt);
        const payload = serializeRun(nextRun);
        if (payload !== lastPayload) {
          lastPayload = payload;
          send(encodeRunEvent(payload));
        }
        if (isFinishedStatus(nextRun.status)) close();
      };

      const pollRun = async () => {
        if (closed || polling) return;
        polling = true;
        try {
          const nextRun = await readServerRun(runId);
          if (closed) return;
          if (nextRun) sendRun(nextRun);
          else close();
        } catch {
          // Keep the SSE connection alive; the next poll or client fallback can recover.
        } finally {
          polling = false;
        }
      };

      closeStream = close;
      request.signal.addEventListener('abort', close, { once: true });
      // Subscribe before the first send() so an immediate enqueue failure
      // cannot leak a late-registered subscriber after close() already ran.
      unsubscribe = subscribeServerRunUpdates(runId, sendRun);
      keepaliveId = setInterval(() => send(': keepalive\n\n'), RUN_EVENT_KEEPALIVE_INTERVAL_MS);
      pollId = setInterval(() => { void pollRun(); }, RUN_EVENT_POLL_INTERVAL_MS);
      send('retry: 1500\n\n');

      if (!closed) await pollRun();
    },
    cancel() {
      closeStream();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}
