const sensitive = /token|password|passwd|api[-_]?key|auth|secret|cookie|session|signature|credential/i;

export function splitEndpoint(value: string) {
  const url = new URL(value.trim());
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw Error('Use an HTTP or HTTPS address without credentials or a fragment.');
  const params: {k:string; v:string}[] = [];
  url.searchParams.forEach((v,k) => {
    if (!k.trim() || sensitive.test(k)) throw Error('Remove empty keys and credentials. Select an authentication profile instead.');
    if (params.some(p => p.k === k.trim())) throw Error('Repeated parameter names are unsupported.');
    params.push({k:k.trim(),v});
  });
  return {baseUrl:url.origin, path:url.pathname, params};
}

// Extract field names locally, without sending sample values to the server.
export function samplePaths(text: string) {
  if (text.length > 65536) throw Error('Use a smaller sample (up to 64K characters).');
  const paths: string[] = [];
  function visit(value: unknown, path: string, depth: number) {
    if (paths.length >= 50) return;
    if (value && typeof value === 'object' && depth < 8) {
      const entries = Array.isArray(value) ? Object.entries(value.slice(0,1)) : Object.entries(value);
      if (entries.length) {
        for (const [key,child] of entries) {
          if (key && !sensitive.test(key)) visit(child, path + '/' + key.replaceAll('~','~0').replaceAll('/','~1'), depth+1);
        }
        return;
      }
    }
    if (path) paths.push(path);
  }
  visit(JSON.parse(text),'',0);
  if (!paths.length) throw Error('Use a JSON object or array with non-sensitive fields.');
  return paths;
}
