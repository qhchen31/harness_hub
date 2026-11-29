import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

export const retentionMs = 30 * 24 * 60 * 60 * 1000;
const tokenMs = 5 * 60 * 1000;
const maxRows = 1_000;
const maxBytes = 2 * 1024 * 1024;
const cookie = 'mhh_reader';
const policy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export interface Conversation {
  id: number;
  task_id: string;
  hub_id: string;
  caller_harness: string | null;
  harness: string;
  model: string | null;
  native_id: string;
  cwd: string;
  prompt: string;
  reply: string;
  status: string;
  created_at: number;
  elapsed_ms: number;
}

export interface ReadSurface {
  port: number;
  exportDirectory: string;
  status(): unknown;
  conversations(limit: number, hubId?: string): Conversation[];
  recovery(entry: Conversation): { native_id: string; cwd: string; command: string } | undefined;
  now?: () => number;
}

export interface WebDisplay {
  issue(): { url: string; token: string; expires_at: string };
  close(): void;
}

function digest(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
}

function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function reject(response: ServerResponse, status: number): void {
  send(response, status, { error: 'Request rejected' });
}

function authenticatedCookie(req: IncomingMessage): string | undefined {
  return req.headers.cookie?.split(';').map((item) => item.trim()).find((item) => item.startsWith(`${cookie}=`))?.slice(cookie.length + 1);
}

function codeBlock(text: string): string {
  return text.split(/\r?\n/).map((line) => `    ${line}`).join('\n');
}

export function formatExport(entries: Conversation[], format: 'jsonl' | 'md'): { body: Buffer; truncated: boolean } {
  const pieces: Buffer[] = [];
  let bytes = 0;
  for (const row of entries.slice(0, maxRows)) {
    const content = format === 'jsonl' ? `${JSON.stringify(row)}\n`
      : `## ${new Date(row.created_at).toISOString()}\n\n`
        + `${codeBlock(`${row.caller_harness ?? 'Primary'} → ${row.harness} | ${row.model ?? ''} | ${row.hub_id} | ${row.status} | ${row.elapsed_ms} ms`)}\n\n`
        + `### Prompt\n\n${codeBlock(row.prompt)}\n\n### Reply\n\n${codeBlock(row.reply)}\n\n`;
    const record = Buffer.from(content, 'utf8');
    if (bytes + record.length > maxBytes) break;
    pieces.push(record);
    bytes += record.length;
  }
  return { body: Buffer.concat(pieces, bytes), truncated: pieces.length < entries.length };
}

export function removeExpiredExports(directory: string, cutoff: number): void {
  const entries = readdirSync(directory, { withFileTypes: true });
  for (const entry of entries) {
    const name = /^mhh-log-(\d{13})-[a-f0-9]{12}\.(?:jsonl|md)$/.exec(entry.name);
    if (entry.isFile() && name && Number(name[1]) < cutoff) unlinkSync(path.join(directory, entry.name));
  }
}

export async function startWeb(surface: ReadSurface): Promise<WebDisplay> {
  const now = surface.now ?? Date.now;
  mkdirSync(surface.exportDirectory, { recursive: true });
  let otp: { digest: Buffer; expires: number } | undefined;
  const sessions = new Map<string, string>();
  const files = new Map([
    ['/', ['panel.html', 'text/html; charset=utf-8']],
    ['/panel.js', ['panel.js', 'text/javascript; charset=utf-8']],
    ['/panel.css', ['panel.css', 'text/css; charset=utf-8']],
  ]);
  const staticFiles = new Map([...files].map(([url, [filename, type]]) =>
    [url, { content: readFileSync(new URL(`../../../src/web/${filename}`, import.meta.url)), type }]));
  let port = surface.port;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Content-Security-Policy', policy);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const host = req.headers.host;
    if (req.headersDistinct.host?.length !== 1 || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) {
      return reject(res, 403);
    }
    const origin = `http://${host}`;
    const actualOrigin = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    const mode = req.headers['sec-fetch-mode'];
    const dest = req.headers['sec-fetch-dest'];
    if ((actualOrigin !== undefined && actualOrigin !== origin) || (site !== 'same-origin' && site !== 'none')) {
      return reject(res, 403);
    }
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) return reject(res, 400);
    const location = new URL(req.url, origin);
    if (location.origin !== origin) return reject(res, 403);
    const resource = location.pathname;
    if (resource === '/login') {
      if (req.method !== 'POST') return reject(res, 405);
      if (location.search || site !== 'same-origin' || actualOrigin !== origin || dest !== 'empty'
        || (mode !== 'same-origin' && mode !== 'cors') || req.headers['content-type'] !== 'application/json') {
        return reject(res, 403);
      }
      const fragments: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 1024) return reject(res, 413);
        fragments.push(bytes);
      }
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(fragments).toString('utf8'));
      } catch {
        return reject(res, 400);
      }
      const candidate = (body as { token?: unknown } | null)?.token;
      if (typeof candidate !== 'string' || !otp || otp.expires <= now() || !timingSafeEqual(digest(candidate), otp.digest)) {
        return reject(res, 401);
      }
      otp = undefined;
      const browserKey = randomBytes(32).toString('base64url');
      const previous = authenticatedCookie(req);
      if (previous && sessions.get(previous) === origin) sessions.delete(previous);
      sessions.set(browserKey, origin);
      res.setHeader('Set-Cookie', `${cookie}=${browserKey}; HttpOnly; SameSite=Strict; Path=/`);
      send(res, 200, { authenticated: true });
      return;
    }
    if (req.method !== 'GET') return reject(res, 405);
    const file = staticFiles.get(resource);
    if (file) {
      if (location.search || (site === 'none' && (resource !== '/' || mode !== 'navigate' || dest !== 'document'))) {
        return reject(res, 403);
      }
      res.writeHead(200, { 'Content-Type': file.type });
      res.end(file.content);
      return;
    }
    if (site !== 'same-origin' || dest !== 'empty' || (mode !== 'same-origin' && mode !== 'cors')) {
      return reject(res, 403);
    }
    if (sessions.get(authenticatedCookie(req) ?? '') !== origin) return reject(res, 401);
    if (resource === '/api/status' && !location.search) return send(res, 200, surface.status());
    const params = new Set(location.searchParams.keys());
    if ([...params].some((key) => key !== 'session' && (resource !== '/api/export' || key !== 'format'))) {
      return reject(res, 400);
    }
    const hubId = location.searchParams.get('session') ?? undefined;
    if (hubId && !/^[\da-f-]{36}$/i.test(hubId)) return reject(res, 400);
    if (resource === '/api/conversations') {
      return send(res, 200, {
        conversations: surface.conversations(100, hubId).map((row) => ({ ...row, recovery: surface.recovery(row) })),
      });
    }
    if (resource === '/api/export') {
      const format = location.searchParams.get('format');
      if (format !== 'jsonl' && format !== 'md') return reject(res, 400);
      const result = formatExport(surface.conversations(maxRows + 1, hubId), format);
      const filename = `mhh-log-${now()}-${randomBytes(6).toString('hex')}.${format}`;
      writeFileSync(path.join(surface.exportDirectory, filename), result.body, { flag: 'wx' });
      res.writeHead(200, {
        'Content-Type': format === 'jsonl' ? 'application/x-ndjson; charset=utf-8' : 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'X-Export-Truncated': String(result.truncated),
        'Content-Length': result.body.length,
      });
      res.end(result.body);
      return;
    }
    reject(res, 404);
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) reject(res, 500);
      else res.destroy();
    });
  });
  async function listen(candidate: number): Promise<void> {
    await new Promise<void>((resolve, rejectStart) => {
      const failed = (error: Error) => {
        server.off('listening', bound);
        rejectStart(error);
      };
      const bound = () => {
        server.off('error', failed);
        resolve();
      };
      server.once('error', failed);
      server.once('listening', bound);
      server.listen(candidate, '127.0.0.1');
    });
  }
  if (port) {
    await listen(port);
  } else {
    // The Windows dynamic-port range can include HTTP ports blocked by Fetch.
    for (let attempt = 0; ; attempt++) {
      try {
        await listen(randomInt(49_152, 65_536));
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= 7 || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw error;
      }
    }
  }
  port = (server.address() as AddressInfo).port;
  return {
    issue() {
      const token = randomBytes(18).toString('base64url');
      const expires = now() + tokenMs;
      otp = { digest: digest(token), expires };
      return { url: `http://127.0.0.1:${port}`, token, expires_at: new Date(expires).toISOString() };
    },
    close() {
      otp = undefined;
      sessions.clear();
      server.close();
      server.closeAllConnections();
    },
  };
}
