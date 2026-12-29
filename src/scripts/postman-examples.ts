/**
 * Saved example responses for the Postman collection.
 *
 * - Success examples come from a real run of the collection (`npm run postman -- --examples
 *   <newman report.json>`); without a report the ones already in the collection file are kept, and
 *   a request that was never recorded gets one derived from its response schema.
 * - Error examples are derived from the documented error responses (one per status code).
 *
 * Recorded values are cleaned: tokens and signatures are replaced, lists are cut to two entries and
 * email addresses outside the demo domain are masked.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DEMO } from './demo-data.js';
import { findOperation, type OpenApiDoc, type PostmanItem } from './postman-tests.js';

type Json = Record<string, unknown>;
interface KeyValue {
  key: string;
  value: string;
}
interface Example {
  id: string;
  name: string;
  originalRequest: Json;
  status: string;
  code: number;
  _postman_previewlanguage: string;
  header: KeyValue[];
  cookie: never[];
  body: string;
}
type Item = PostmanItem & { response?: Example[] };

const RECORDED = 'recorded-';
const STATUS: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  302: 'Found',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  410: 'Gone',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Content',
};

/** Stable ids (folder path + name), so a run report finds its request again. */
export function assignIds(items: Item[], parents: string[] = []): void {
  const seen = new Map<string, number>();
  for (const it of items) {
    const path = [...parents, it.name];
    const nth = seen.get(it.name) ?? 0;
    seen.set(it.name, nth + 1);
    const h = createHash('sha256')
      .update(`${path.join(' / ')}#${nth}`)
      .digest('hex');
    it.id = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
    if (it.item) assignIds(it.item, path);
  }
}

const requestsOf = (items: Item[]): Item[] =>
  items.flatMap((it) => (it.item ? requestsOf(it.item) : it.request ? [it] : []));

// ---------- cleaning ----------

const SECRET_KEY =
  /^(access|refresh|guest|cart|csrf|challenge|socket|session)?token$|secret|otpauth|^pairingcode$|signature|^policy$|credential|x-amz-(security|date)|^password$/i;

const cleanText = (s: string) =>
  s
    .replaceAll('http://localhost:4100', '{{baseUrl}}')
    .replace(/localhost:19000\/[\w-]+/g, 'localhost:19000/restaurant-dk-media')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, (m) =>
      m.endsWith(`@${DEMO.domain}`) || /(\.|@)(example|test|invalid)(\.\w+)?$/.test(m)
        ? m
        : `person@${DEMO.domain}`,
    )
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, 'example-token')
    .replace(/([?&](?:token|X-Amz-\w+)=)[^&"\s]+/gi, '$1example');

function clean(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.slice(0, 2).map((v) => clean(v, key));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, k)]));
  if (typeof value !== 'string') return value;
  if (SECRET_KEY.test(key)) return 'example-value';
  const text = cleanText(value);
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}

// ---------- recorded examples ----------

interface Report {
  run: {
    executions: {
      item: { id: string };
      request: {
        method: string;
        header?: KeyValue[];
        url: { path?: string[]; query?: KeyValue[] };
        body?: { mode?: string; raw?: string };
      };
      response?: {
        code: number;
        status: string;
        header: KeyValue[];
        stream?: { type: 'Buffer'; data: number[] };
      };
    }[];
  };
}

function sentRequest(r: Report['run']['executions'][number]['request']): Json {
  const path = r.url.path ?? [];
  const query = r.url.query ?? [];
  const keep = (r.header ?? []).filter((h) =>
    /^(content-type|idempotency-key|x-rdk-client|x-support-session)$/i.test(h.key),
  );
  let raw = r.body?.raw;
  if (raw) {
    try {
      raw = JSON.stringify(clean(JSON.parse(raw)), null, 2);
    } catch {
      raw = cleanText(raw);
    }
  }
  return {
    method: r.method,
    header: keep.map(({ key, value }) => ({ key, value })),
    ...(raw ? { body: { mode: 'raw', raw, options: { raw: { language: 'json' } } } } : {}),
    url: {
      raw: `{{baseUrl}}/${path.join('/')}${query.length ? `?${query.map((q) => `${q.key}=${q.value}`).join('&')}` : ''}`,
      host: ['{{baseUrl}}'],
      path,
      ...(query.length ? { query: query.map(({ key, value }) => ({ key, value })) } : {}),
    },
  };
}

function fromReport(file: string): Map<string, Example> {
  const report = JSON.parse(readFileSync(file, 'utf8')) as Report;
  const out = new Map<string, Example>();
  for (const e of report.run.executions) {
    const res = e.response;
    if (!res) continue;
    const type = res.header.find((h) => h.key.toLowerCase() === 'content-type')?.value ?? '';
    let body = Buffer.from(res.stream?.data ?? []).toString('utf8');
    let code = '';
    if (type.includes('json') && body) {
      const parsed = clean(JSON.parse(body)) as Json;
      if (res.code >= 400 && typeof parsed.code === 'string') code = parsed.code;
      body = JSON.stringify(parsed, null, 2);
    } else if (type.includes('pdf')) {
      body = '(PDF file: use "Send and Download")';
    } else {
      body = cleanText(body).split('\n').slice(0, 5).join('\n');
    }
    out.set(e.item.id, {
      id: `${RECORDED}${e.item.id}`,
      name: `${res.code} ${code || (STATUS[res.code] ?? res.status)}`,
      originalRequest: sentRequest(e.request),
      status: STATUS[res.code] ?? res.status,
      code: res.code,
      _postman_previewlanguage: type.includes('json') ? 'json' : 'text',
      header: res.header
        .filter((h) => /^(content-type|location|idempotent-replayed)$/i.test(h.key))
        .map(({ key, value }) => ({ key, value: cleanText(value) })),
      cookie: [],
      body,
    });
  }
  return out;
}

function fromCollection(file: string): Map<string, Example> {
  const out = new Map<string, Example>();
  if (!existsSync(file)) return out;
  const old = JSON.parse(readFileSync(file, 'utf8')) as { item: Item[] };
  for (const it of requestsOf(old.item))
    for (const r of it.response ?? [])
      if (r.id?.startsWith(RECORDED)) out.set(r.id.slice(RECORDED.length), r);
  return out;
}

// ---------- derived examples ----------

const UUID = '01a2b1ab-ef0b-7100-a487-2e9d33818bd1';

function fromSchema(node: Json | undefined, doc: OpenApiDoc, key = '', depth = 0): unknown {
  if (!node || depth > 8) return null;
  if (typeof node.$ref === 'string')
    return fromSchema(
      doc.components?.schemas?.[node.$ref.replace('#/components/schemas/', '')],
      doc,
      key,
      depth + 1,
    );
  if (node.example !== undefined) return node.example;
  if (Array.isArray(node.allOf)) {
    const parts = (node.allOf as Json[])
      .map((s) => fromSchema(s, doc, key, depth + 1))
      .filter((v) => v && typeof v === 'object');
    return Object.assign({}, ...parts) as Json;
  }
  const variants = (node.anyOf ?? node.oneOf) as Json[] | undefined;
  if (variants)
    return fromSchema(variants.find((s) => s.type !== 'null') ?? variants[0], doc, key, depth + 1);
  if (Array.isArray(node.enum)) return node.enum[0];
  if (node.const !== undefined) return node.const;
  const type = Array.isArray(node.type) ? node.type.find((t) => t !== 'null') : node.type;
  if (type === 'object')
    return Object.fromEntries(
      Object.entries((node.properties ?? {}) as Record<string, Json>).map(([k, v]) => [
        k,
        fromSchema(v, doc, k, depth + 1),
      ]),
    );
  if (type === 'array') return [fromSchema(node.items as Json, doc, key, depth + 1)];
  if (type === 'integer' || type === 'number') return Math.max(1, Number(node.minimum ?? 1));
  if (type === 'boolean') return true;
  if (type !== 'string') return null;
  if (node.format === 'uuid') return UUID;
  if (node.format === 'date-time') return '2030-01-01T12:00:00.000Z';
  if (node.format === 'date') return '2030-01-01';
  if (node.format === 'email' || /email$/i.test(key)) return `customer@${DEMO.domain}`;
  if (node.format === 'uri') return 'https://example.test/page';
  return SECRET_KEY.test(key) ? 'example-value' : 'example';
}

function derived(it: Item, code: number, body: string, name: string, type: string): Example {
  const { method, header, url } = it.request as unknown as Json;
  return {
    id: `derived-${it.id}-${code}`,
    name,
    originalRequest: { method, header, url },
    status: STATUS[code] ?? '',
    code,
    _postman_previewlanguage: type.includes('json') ? 'json' : 'text',
    header: type ? [{ key: 'Content-Type', value: type }] : [],
    cookie: [],
    body,
  };
}

/** Adds the saved examples to every request; returns how many success examples were recorded. */
export function addExamples(
  items: Item[],
  doc: OpenApiDoc,
  source: { report?: string; previous: string },
): { recorded: number; derived: number } {
  const known = fromCollection(source.previous);
  if (source.report) for (const [id, e] of fromReport(source.report)) known.set(id, e);
  // A skipped sign-in (already signed in) borrows the example of the same sign-in elsewhere.
  const byName = new Map<string, Example>();
  const label = (name: string) => name.replace(/ \(skipped if already signed in\)$/, '');
  const all = requestsOf(items);
  for (const it of all) {
    const e = known.get(it.id!);
    if (e && e.code < 400 && !byName.has(label(it.name))) byName.set(label(it.name), e);
  }
  const count = { recorded: 0, derived: 0 };
  for (const it of all) {
    const own = known.get(it.id!) ?? byName.get(label(it.name));
    const examples: Example[] = own ? [{ ...own, id: `${RECORDED}${it.id}` }] : [];
    const found = findOperation(doc, it.request!.method, it.request!.url.path);
    const responses = (found?.op.responses ?? {}) as Record<
      string,
      { description?: string; content?: Record<string, { schema?: Json }> }
    >;
    for (const [status, r] of Object.entries(responses)) {
      const code = Number(status);
      if (examples.some((e) => e.code === code) || !(code in STATUS)) continue;
      if (code < 400) {
        // A real success is enough; the other documented ones are only added when there is none.
        if (examples.some((e) => e.code < 400)) continue;
        const [type = '', media] = Object.entries(r.content ?? {})[0] ?? [];
        const body = type.includes('json')
          ? JSON.stringify(fromSchema(media?.schema, doc), null, 2)
          : '';
        examples.unshift(derived(it, code, body, `${code} ${STATUS[code]}`, type));
        continue;
      }
      const codes = (r.description ?? '').match(
        /\b[A-Z][A-Z0-9]*(_[A-Z0-9]+)+\b|\bUNAUTHORIZED\b|\bFORBIDDEN\b/g,
      );
      const fallback: Record<number, string> = {
        400: 'VALIDATION_FAILED',
        401: 'UNAUTHORIZED',
        403: 'FORBIDDEN',
        404: 'NOT_FOUND',
      };
      const problem = codes?.[0] ?? fallback[code] ?? 'CONFLICT';
      const detail: Record<string, string> = {
        VALIDATION_FAILED: 'The request contains invalid fields',
        UNAUTHORIZED: 'Authentication required',
        FORBIDDEN: 'Not allowed',
        NOT_FOUND: 'Resource not found',
      };
      const body = {
        type: `urn:problem-type:${problem.toLowerCase().replaceAll('_', '-')}`,
        title: STATUS[code],
        status: code,
        code: problem,
        detail: detail[problem] ?? r.description,
        ...(problem === 'VALIDATION_FAILED'
          ? { errors: [{ path: 'field', message: 'Invalid input', code: 'invalid_type' }] }
          : {}),
        requestId: UUID,
      };
      examples.push(
        derived(
          it,
          code,
          JSON.stringify(body, null, 2),
          `${code} ${problem}`,
          'application/problem+json',
        ),
      );
    }
    it.response = examples;
    if (own) count.recorded += 1;
    else count.derived += 1;
  }
  return count;
}

// ---------- "Needs" ----------

/** Describes which earlier request fills the variables a request uses. */
export function addNeeds(items: Item[], variables: Record<string, string>): void {
  const flat: { it: Item; folder: string }[] = items.flatMap((f) =>
    requestsOf(f.item ?? []).map((it) => ({ it, folder: f.name })),
  );
  const sets = flat.map(({ it }) => {
    const code = (it.event ?? []).flatMap((e) => e.script.exec).join('\n');
    return new Set([...code.matchAll(/collectionVariables\.set\('(\w+)'/g)].map((m) => m[1]!));
  });
  const unknown: string[] = [];
  flat.forEach(({ it, folder }, i) => {
    const request = it.request as unknown as Json;
    const used = new Set(
      [
        ...JSON.stringify([request.url, request.body, request.header]).matchAll(/\{\{(\w+)\}\}/g),
      ].map((m) => m[1]!),
    );
    const lines: string[] = [];
    for (const name of used) {
      if (!(name in variables)) {
        unknown.push(`{{${name}}} in "${it.name}"`);
        continue;
      }
      if (sets[i]!.has(name) && (it.event ?? []).some((e) => e.listen === 'prerequest')) continue;
      const before = flat.map((_, j) => j).filter((j) => j !== i && sets[j]!.has(name));
      if (!before.length) continue;
      // The nearest earlier request, in the same folder when there is one.
      const from =
        before.filter((j) => j < i && flat[j]!.folder === folder).pop() ??
        before.filter((j) => j < i).pop() ??
        before[0]!;
      const source = flat[from]!;
      lines.push(
        `- \`${name}\` ← "${source.it.name}"${source.folder === folder ? '' : ` in **${source.folder}**`}`,
      );
    }
    if (lines.length)
      request.description = [
        request.description,
        `**Needs** (run these first):\n${lines.join('\n')}`,
      ]
        .filter(Boolean)
        .join('\n\n');
  });
  if (unknown.length) throw new Error(`Postman: no such variable: ${unknown.join(', ')}`);
}
