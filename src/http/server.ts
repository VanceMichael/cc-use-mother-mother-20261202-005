import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ensure, Fault, object, utcDay } from '../contracts.ts';
import type { Input } from '../contracts.ts';
import { expireOffers } from '../agreements/reservations.ts';
import type { DeskDatabase } from '../storage/database.ts';
import type { Identities } from './identity.ts';
import { routeFor } from './routes.ts';

const bodyLimit = 256 * 1024;

async function parseInput(request: IncomingMessage): Promise<Input> {
  const contentType = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  ensure(contentType === 'application/json', 415, 'JSON_REQUIRED', '写入请求须使用 application/json');
  const length = Number(request.headers['content-length'] ?? 0);
  ensure(length <= bodyLimit, 413, 'BODY_TOO_LARGE', '请求体超过 256 KiB');
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    ensure(size <= bodyLimit, 413, 'BODY_TOO_LARGE', '请求体超过 256 KiB');
    buffers.push(bytes);
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buffers)));
  } catch {
    throw new Fault(400, 'INVALID_JSON', '请求体不是有效 UTF-8 JSON');
  }
  // 限制对象嵌套，使操作键的规范化与字段校验使用有界的栈。
  const pending: { value: unknown; depth: number }[] = [{ value: decoded, depth: 0 }];
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (value !== null && typeof value === 'object') {
      ensure(depth < 32, 400, 'JSON_TOO_DEEP', '请求体嵌套最多 32 层');
      for (const child of Object.values(value)) {
        pending.push({ value: child, depth: depth + 1 });
      }
    }
    ensure(typeof value !== 'number' || Number.isFinite(value), 400, 'INVALID_NUMBER', '数值超出表示范围');
  }
  return object(decoded);
}

function respond(response: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) {
  const body = JSON.stringify(data);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(body)),
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  response.end(body);
}

function keyFor(request: IncomingMessage) {
  const key = request.headers['idempotency-key'];
  ensure(typeof key === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(key),
    400, 'IDEMPOTENCY_KEY_REQUIRED', '写入请求需要有效的 Idempotency-Key');
  return key;
}

function errorResponse(response: ServerResponse, error: unknown, onError: (error: unknown) => void) {
  if (response.destroyed) {
    return;
  }
  if (error instanceof Fault) {
    const headers: Record<string, string> = {};
    if (error.status === 401) headers['www-authenticate'] = 'Bearer';
    if (error.status === 405) headers.allow = (error.details as { allow: string[] }).allow.join(', ');
    respond(response, error.status, {
      error: { code: error.code, message: error.message, details: error.details },
    }, headers);
    return;
  }
  const sqliteError = (error as { errcode?: number } | undefined)?.errcode;
  if (sqliteError !== undefined && [5, 6].includes(sqliteError & 0xff)) {
    respond(response, 503, { error: { code: 'DESK_BUSY', message: '业务写入暂时繁忙，可复用操作键重试' } },
      { 'retry-after': '1' });
    return;
  }
  onError(error);
  respond(response, 500, { error: { code: 'INTERNAL_ERROR', message: '业务操作未完成' } });
}

export function deskServer(db: DeskDatabase, identities: Identities, options: {
  clock?: () => number;
  onError?: (error: unknown) => void;
} = {}) {
  const clock = options.clock ?? Date.now;
  const onError = options.onError ?? (() => console.error('服务遇到未处理的内部错误'));
  return createServer({ requestTimeout: 15_000, headersTimeout: 8_000, keepAliveTimeout: 2_000 },
    async (request, response) => {
      try {
        const method = request.method ?? '';
        const url = request.url ?? '';
        if (method === 'GET' && url === '/health') {
          db.read(() => db.get('grids', '1'));
          respond(response, 200, { status: 'ok' });
          return;
        }
        ensure(url.startsWith('/v1/') && !url.includes('?'), 404, 'NOT_FOUND', '接口不存在');
        const path = url.slice(3);
        const { route, params } = routeFor(method, path);
        const actor = identities.authenticate(request.headers.authorization);
        ensure(route.roles === 'all' || route.roles.includes(actor.role), 403, 'ROLE_FORBIDDEN', '此角色无法办理该操作');
        const key = method === 'POST' ? keyFor(request) : null;
        const input = method === 'POST' ? await parseInput(request) : {};
        db.write(() => expireOffers(db, clock()));
        const execute = (now: number) => route.run({ db, actor, params, input, now, today: utcDay(now) });
        if (key) {
          const result = db.command({ actor, input, clock, path, key, status: route.status }, execute);
          respond(response, result.status, result.value, result.replayed ? { 'idempotency-replayed': 'true' } : {});
        } else {
          const value = db.read(() => execute(clock()));
          respond(response, route.status, value);
        }
      } catch (error) {
        request.resume();
        errorResponse(response, error, onError);
      }
    });
}
