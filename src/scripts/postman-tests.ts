/**
 * Test scripts for the generated Postman collections (`npm run postman`). Every request asserts its
 * expected status and, for JSON success responses, the response schema from the API docs (converted
 * from OpenAPI 3.1 to the JSON Schema dialect Postman's `jsonSchema` assertion understands).
 * Only standard Postman sandbox APIs are used, so the same scripts run in the app and in Newman.
 */

type Json = Record<string, unknown>;

export interface DocOperation {
  responses: Record<string, { content?: Record<string, { schema?: Json }> }>;
}
export interface OpenApiDoc {
  paths: Record<string, Record<string, DocOperation>>;
  components?: { schemas?: Record<string, Json> };
}

/** Formats ajv 6 knows; others (e.g. `binary`) are dropped rather than failing compilation. */
const KNOWN_FORMATS = new Set(['date-time', 'date', 'time', 'email', 'uuid', 'uri', 'hostname']);
const DROP = new Set(['example', 'examples', 'externalDocs', 'xml', 'discriminator', 'readOnly']);

/**
 * Steps of the flows that are meant to fail (the collection shows the error on purpose): the
 * planned status and error code. Keyed by request name; anything else must succeed.
 */
export const EXPECTED_ERRORS: Record<string, { status: number | number[]; code: string[] }> = {
  'Confirm an email address with the emailed token': { status: 400, code: ['TOKEN_INVALID'] },
  'Set a new password with the emailed token (logs out all sessions)': {
    status: 400,
    code: ['TOKEN_INVALID'],
  },
  'Verify an SMS code': { status: 400, code: ['OTP_INVALID'] },
  'Verify the email with the 6-digit code from the email': {
    status: 400,
    code: ['OTP_EXPIRED', 'OTP_INVALID'],
  },
  'Download the export (JSON file)': { status: 409, code: ['EXPORT_NOT_READY'] },
  'Delete my account': { status: 403, code: ['REAUTH_FAILED'] },
  'Reject with a reason': { status: 409, code: ['ORDER_TRANSITION_NOT_ALLOWED'] },
  'Reject with a reason (the applicant is emailed and may apply again)': {
    status: 409,
    code: ['APPLICATION_NOT_PENDING'],
  },
  'Accept a staff invitation (link from SMS or email)': { status: 400, code: ['TOKEN_INVALID'] },
  'After a failed delivery: close it (payment uncollected)': {
    status: 409,
    code: ['ORDER_NOT_FAILED'],
  },
  'Paid at the counter (cash, terminal or split)': {
    status: 409,
    code: ['PAYMENT_STATE_CONFLICT'],
  },
  'Acknowledge a cancelled ticket (it leaves every screen)': {
    status: 409,
    code: ['KITCHEN_NOT_CANCELLED'],
  },
  'The file is uploaded: start processing (idempotent)': { status: 409, code: ['UPLOAD_MISSING'] },
  "Change an admin's role": { status: 409, code: ['CANNOT_CHANGE_SELF'] },
  'Remove admin access': { status: 409, code: ['CANNOT_CHANGE_SELF'] },
  // F30: the demo has no dead event. 409 for a live event, 404 once retention removed the id.
  'Replay a dead outbox event (super)': {
    status: [409, 404],
    code: ['OUTBOX_NOT_DEAD', 'NOT_FOUND'],
  },
};

/** Checks every response gets: time, request id, security headers, problem documents. */
export const COLLECTION_CHECKS = [
  "const maxMs = Number(pm.variables.get('maxResponseMs') || 3000);",
  "pm.test('responds within ' + maxMs + ' ms', () => pm.expect(pm.response.responseTime).to.be.below(maxMs));",
  "pm.test('has a request id', () => pm.expect(pm.response.headers.get('x-request-id')).to.be.a('string').and.not.empty);",
  "pm.test('security headers', () => pm.expect(pm.response.headers.get('x-content-type-options')).to.eql('nosniff'));",
  'if (pm.response.code >= 400) {',
  "  pm.test('errors are problem documents with a code', () => {",
  "    pm.expect(pm.response.headers.get('content-type')).to.include('application/problem+json');",
  "    pm.expect(pm.response.json().code).to.be.a('string');",
  '  });',
  '}',
];

function convert(node: unknown, refs: Set<string>): unknown {
  if (Array.isArray(node)) return node.map((n) => convert(n, refs));
  if (!node || typeof node !== 'object') return node;
  const s = node as Json;
  // zod-to-openapi's nullable reference: allOf [ref, {type: [..., 'null']}] → ref or null.
  if (Array.isArray(s.allOf) && s.allOf.length === 2) {
    const [a, b] = s.allOf as Json[];
    const ref = [a, b].find((x) => typeof x?.$ref === 'string');
    const other = [a, b].find((x) => x !== ref);
    if (
      ref &&
      other &&
      Object.keys(other).every((k) => k === 'type' || k === 'description') &&
      Array.isArray(other.type) &&
      other.type.includes('null')
    ) {
      return { anyOf: [convert(ref, refs), { type: 'null' }] };
    }
  }
  const out: Json = {};
  for (const [k, v] of Object.entries(s)) {
    if (DROP.has(k) || k.startsWith('x-')) continue;
    if (k === 'format' && !KNOWN_FORMATS.has(String(v))) continue;
    if (k === '$ref' && typeof v === 'string') {
      const name = v.replace('#/components/schemas/', '');
      refs.add(name);
      out.$ref = `#/definitions/${name}`;
      continue;
    }
    out[k] = k === 'properties' ? mapValues(v as Json, refs) : convert(v, refs);
  }
  return out;
}

const mapValues = (o: Json, refs: Set<string>) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, convert(v, refs)]));

/** A self-contained JSON Schema (only the referenced definitions, transitively). */
export function jsonSchemaOf(schema: Json, doc: OpenApiDoc): Json {
  const refs = new Set<string>();
  const root = convert(schema, refs) as Json;
  const definitions: Json = {};
  const queue = [...refs];
  while (queue.length) {
    const name = queue.shift()!;
    if (name in definitions) continue;
    const found = new Set<string>();
    definitions[name] = convert(doc.components?.schemas?.[name] ?? {}, found);
    for (const f of found) if (!(f in definitions)) queue.push(f);
  }
  return Object.keys(definitions).length ? { ...root, definitions } : root;
}

/** The documented operation of a request: path segments `{{var}}` match `{param}`. */
export function findOperation(
  doc: OpenApiDoc,
  method: string,
  segments: string[],
): { path: string; op: DocOperation } | null {
  for (const [path, ops] of Object.entries(doc.paths)) {
    const parts = path.split('/').filter(Boolean);
    if (parts.length !== segments.length) continue;
    const same = parts.every((p, i) => {
      const s = segments[i]!;
      // A whole-segment parameter: one variable or a literal value (not `{{period}}.pdf`).
      if (/^\{\w+\}$/.test(p)) return /^\{\{\w+\}\}$/.test(s) || !s.includes('{{');
      // `{period}.pdf` against `{{statementPeriod}}.pdf`
      if (p.includes('{')) return s.replace(/\{\{\w+\}\}/g, 'X') === p.replace(/\{\w+\}/g, 'X');
      return s === p;
    });
    const op = ops[method.toLowerCase()];
    if (same && op) return { path, op };
  }
  return null;
}

/** Test lines for one request. */
export function requestTests(name: string, op: DocOperation, doc: OpenApiDoc): string[] {
  const expected = EXPECTED_ERRORS[name];
  if (expected) {
    const statuses = ([] as number[]).concat(expected.status);
    return [
      `pm.test('planned error ${statuses.join('|')} ${expected.code.join('|')}', () => {`,
      `  pm.expect(${JSON.stringify(statuses)}).to.include(pm.response.code);`,
      `  pm.expect(${JSON.stringify(expected.code)}).to.include(pm.response.json().code);`,
      '});',
    ];
  }
  // Success, or a documented redirect (browser endpoints such as Google sign-in).
  const ok = Object.keys(op.responses)
    .filter((c) => /^[23]/.test(c))
    .map(Number);
  const lines =
    ok.length === 1
      ? [`pm.test('status ${ok[0]}', () => pm.response.to.have.status(${ok[0]}));`]
      : [
          `pm.test('status ${ok.join(' or ')}', () => pm.expect(${JSON.stringify(ok)}).to.include(pm.response.code));`,
        ];
  if (ok.some((c) => c >= 300)) {
    lines.push(
      "if (pm.response.code >= 300) pm.test('redirect has a Location', () => pm.expect(pm.response.headers.get('location')).to.be.a('string').and.not.empty);",
    );
  }
  for (const code of ok) {
    const content = op.responses[String(code)]?.content ?? {};
    const json = content['application/json']?.schema;
    if (json) {
      const schema = JSON.stringify(jsonSchemaOf(json, doc));
      lines.push(
        `if (pm.response.code === ${code}) pm.test('body matches the API docs', () => pm.response.to.have.jsonSchema(${schema}));`,
      );
    } else {
      const type = Object.keys(content)[0];
      if (type) {
        lines.push(
          `if (pm.response.code === ${code}) pm.test('content type ${type}', () => pm.expect(pm.response.headers.get('content-type')).to.include('${type}'));`,
        );
      }
    }
  }
  return lines;
}

interface PostmanItem {
  name: string;
  item?: PostmanItem[];
  event?: { listen: string; script: { type: string; exec: string[] } }[];
  request?: { method: string; url: { path: string[] } };
}

/**
 * Adds the checks to every request of a collection (hand-built ones too, matched to their
 * documented operation by method and path). Returns the requests no operation matched.
 */
export function addTests(items: PostmanItem[], doc: OpenApiDoc): string[] {
  const unmatched: string[] = [];
  const visit = (it: PostmanItem) => {
    if (it.item) return it.item.forEach(visit);
    if (!it.request) return;
    const found = findOperation(doc, it.request.method, it.request.url.path);
    if (!found) return void unmatched.push(`${it.request.method} ${it.request.url.path.join('/')}`);
    const lines = requestTests(it.name, found.op, doc);
    const events = (it.event ??= []);
    const test = events.find((e) => e.listen === 'test');
    if (test) test.script.exec = [...lines, ...test.script.exec];
    else events.push({ listen: 'test', script: { type: 'text/javascript', exec: lines } });
  };
  items.forEach(visit);
  return unmatched;
}

// ---------- environments ----------

export interface EnvVar {
  key: string;
  value: string;
  type?: 'default' | 'secret';
}

export function environment(name: string, values: EnvVar[]) {
  return {
    name,
    values: values.map((v) => ({
      key: v.key,
      value: v.value,
      type: v.type ?? 'default',
      enabled: true,
    })),
    _postman_variable_scope: 'environment',
  };
}
