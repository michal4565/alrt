import type { Assertion } from '../config/schema.js';

/** RFC 6901 JSON Pointer lookup. Returns {found:false} when any segment is missing. */
export function pointer(doc: unknown, path: string): { found: boolean; value?: unknown } {
  if (path === '' || path === '/') return { found: true, value: doc };
  let node: unknown = doc;
  for (const raw of path.slice(1).split('/')) {
    const seg = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(node)) {
      if (!/^\d+$/.test(seg) || Number(seg) >= node.length) return { found: false };
      node = node[Number(seg)];
    } else if (node && typeof node === 'object') {
      if (!Object.prototype.hasOwnProperty.call(node, seg)) return { found: false };
      node = (node as Record<string, unknown>)[seg];
    } else return { found: false };
  }
  return { found: true, value: node };
}

function typeOf(v: unknown): string {
  return v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
}

/**
 * Evaluates one declarative assertion. The failure text names the path and the expected value from
 * configuration but describes the observed value only by type/size, so response data (which may be
 * personal or sensitive) is never copied into results, logs or email.
 */
export function evaluateAssertion(doc: unknown, a: Assertion): { ok: true } | { ok: false; expected: string; observed: string } {
  const { found, value } = pointer(doc, a.path);
  const shape = () => {
    if (!found) return 'missing';
    const t = typeOf(value);
    if (t === 'array') return `array(${(value as unknown[]).length})`;
    if (t === 'string') return `string(len ${(value as string).length})`;
    return t;
  };
  if (a.exists === false) return found ? { ok: false, expected: `${a.path} absent`, observed: `present (${shape()})` } : { ok: true };
  if (!found) return { ok: false, expected: describe(a), observed: `${a.path} missing` };
  if (a.type && typeOf(value) !== a.type) return { ok: false, expected: describe(a), observed: `${a.path} is ${shape()}` };
  if (a.nonEmpty) {
    const empty = value == null || value === '' || (Array.isArray(value) && value.length === 0) || (typeof value === 'object' && Object.keys(value as object).length === 0);
    if (empty) return { ok: false, expected: describe(a), observed: `${a.path} is empty (${shape()})` };
  }
  if (a.equals !== undefined && value !== a.equals) return { ok: false, expected: describe(a), observed: `${a.path} has a different value (${shape()})` };
  if (a.oneOf && !a.oneOf.includes(value as never)) return { ok: false, expected: describe(a), observed: `${a.path} not in allowed set (${shape()})` };
  return { ok: true };
}

function describe(a: Assertion): string {
  if (a.equals !== undefined) return `${a.path} equals ${JSON.stringify(a.equals)}`;
  if (a.oneOf) return `${a.path} one of ${JSON.stringify(a.oneOf)}`;
  if (a.nonEmpty) return `${a.path} non-empty`;
  if (a.type) return `${a.path} is ${a.type}`;
  return `${a.path} exists`;
}
