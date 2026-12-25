import { NextRequest, NextResponse } from 'next/server';
import {
  checkProxyRateLimit,
  corsPreflightResponse,
  MAX_BODY_SIZE,
  proxyErrorResponse,
  proxyUpstreamFormDataStream,
  validateRequest,
} from '@/lib/server-proxy';
import { readLimitedBody } from '@/lib/limited-body';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const OPTIONS = corsPreflightResponse;

class ClientInputError extends Error {}

function dataUrlToBlob(dataUrl: string): { blob: Blob; mime: string } {
  const match = dataUrl.match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/);
  if (!match) throw new ClientInputError('图片数据格式无效');

  const rawMime = (match[1] || 'image/png').toLowerCase();
  const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  if (!/^image\/(png|jpeg|webp|gif)$/.test(mime)) {
    throw new ClientInputError('不支持的图片类型');
  }

  const isBase64 = !!match[2];
  const data = (match[3] || '').replace(/\s+/g, '');
  let buffer: Buffer;
  try {
    buffer = isBase64
      ? Buffer.from(data, 'base64')
      : Buffer.from(decodeURIComponent(data), 'utf8');
  } catch {
    throw new ClientInputError('图片数据格式无效');
  }
  if (buffer.byteLength === 0) throw new ClientInputError('图片数据格式无效');
  return { blob: new Blob([new Uint8Array(buffer)], { type: mime }), mime };
}

function extensionForMime(mime: string): string {
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/gif') return 'gif';
  return 'png';
}

function appendImage(form: FormData, field: string, value: string, index: number) {
  const { blob, mime } = dataUrlToBlob(value);
  form.append(field, blob, `${field}-${index}.${extensionForMime(mime)}`);
}

function buildMultipartForm(body: unknown): FormData {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ClientInputError('请求 JSON 格式错误');
  }
  const record = body as Record<string, unknown>;
  const form = new FormData();
  const images = Array.isArray(record.images) ? record.images : [];
  let imageCount = 0;

  for (const item of images) {
    if (!item || typeof item !== 'object') continue;
    const itemRecord = item as Record<string, unknown>;
    const value = itemRecord.image_url || itemRecord.dataUrl || itemRecord.url;
    if (typeof value === 'string' && value.startsWith('data:')) {
      appendImage(form, 'image[]', value, imageCount);
      imageCount++;
    }
  }

  if (imageCount === 0) throw new ClientInputError('未找到可上传的图片数据');

  if (typeof record.mask === 'string' && record.mask.startsWith('data:')) {
    appendImage(form, 'mask', record.mask, 0);
  }

  for (const [key, value] of Object.entries(record)) {
    if (key === 'images' || key === 'mask' || value === undefined || value === null) continue;
    if (Array.isArray(value) || typeof value === 'object') continue;
    form.append(key, String(value));
  }

  return form;
}

export async function POST(request: NextRequest) {
  const rateLimited = checkProxyRateLimit(request);
  if (rateLimited) return rateLimited;

  const validated = await validateRequest(request);
  if (validated instanceof NextResponse) return validated;

  const origin = request.headers.get('origin') || '';
  try {
    const limited = await readLimitedBody(request, MAX_BODY_SIZE);
    if ('tooLarge' in limited) {
      return proxyErrorResponse(origin, '请求体超过上限 32MB', 413);
    }
    const contentType = request.headers.get('content-type') || '';
    let form: FormData;
    try {
      if (contentType.toLowerCase().includes('multipart/form-data')) {
        form = await new Response(limited.body, { headers: { 'content-type': contentType } }).formData();
      } else {
        let body: unknown;
        try {
          body = JSON.parse(new TextDecoder().decode(limited.body));
        } catch {
          return proxyErrorResponse(origin, '请求 JSON 格式错误', 400);
        }
        form = buildMultipartForm(body);
      }
    } catch (inputError: unknown) {
      const msg = inputError instanceof ClientInputError
        ? inputError.message
        : '请求数据格式错误';
      return proxyErrorResponse(origin, msg, 400);
    }

    return await proxyUpstreamFormDataStream(
      validated.baseUrl, validated.apiKey,
      '/images/edits', form, origin,
      request.signal,
      {
        addresses: validated.addresses,
        sseExpected: form.get('stream') === 'true',
      },
    );
  } catch (err: unknown) {
    return proxyErrorResponse(origin, (err as Error).message || '代理请求失败', 502);
  }
}
