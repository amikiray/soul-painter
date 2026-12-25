import { NextRequest, NextResponse } from 'next/server';
import { toPublicServerRun } from '@/lib/server-runs';
import { assertRunAuthorized } from '@/lib/server-run-auth';
import { cancelServerRun, ensureServerRunStarted } from '@/lib/server-runner';
import { readServerRun } from '@/lib/server-run-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ runId: string }>;
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  const { runId } = await params;
  const run = await readServerRun(runId);
  if (!run) return NextResponse.json({ error: '任务不存在' }, { status: 404 });
  if (!assertRunAuthorized(request, run)) return NextResponse.json({ error: '无权访问任务' }, { status: 404 });
  if (run.status === 'queued' || run.status === 'running') {
    void ensureServerRunStarted(run.id);
  }
  return NextResponse.json({ ok: true, run: toPublicServerRun(run) });
}

export async function DELETE(request: NextRequest, { params }: RouteParams) {
  const { runId } = await params;
  const run = await readServerRun(runId);
  if (!run) return NextResponse.json({ error: '任务不存在' }, { status: 404 });
  if (!assertRunAuthorized(request, run)) return NextResponse.json({ error: '无权访问任务' }, { status: 404 });
  await cancelServerRun(runId);
  // Return the real final state: a run that completed just before the cancel
  // keeps its result, so the client must not paint "已取消" over it blindly.
  const updated = await readServerRun(runId);
  return NextResponse.json({ ok: true, run: updated ? toPublicServerRun(updated) : null });
}
