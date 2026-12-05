// OAuth providers return to mobile:///oauth/<provider>?status=…; the screen that
// finishes the connection lives at /gmail. Rewrite so the return never hits a 404.
export function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  try {
    const queryStart = path.indexOf('?');
    const route = queryStart === -1 ? path : path.slice(0, queryStart);
    const query = queryStart === -1 ? '' : path.slice(queryStart);
    if (/(^|\/)oauth\/[\w-]+\/?$/i.test(route)) return `/gmail${query}`;
    return path;
  } catch {
    return '/';
  }
}
