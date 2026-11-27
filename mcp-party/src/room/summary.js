// One-line, human-readable summaries of tool calls ("Read src/store.js", "Ran npm test").

import path from 'node:path';

const first = (o, ...keys) => {
  for (const k of keys) if (o && typeof o[k] === 'string' && o[k]) return o[k];
  return null;
};
const clip = (s, n = 60) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function toolSummary(name = 'tool', input = {}, root = '') {
  const rel = (p) => {
    if (!p) return p;
    const r = root && path.isAbsolute(p) ? path.relative(root, p) : p;
    return r && !r.startsWith('..') ? r : p;
  };
  const n = String(name);
  const lower = n.toLowerCase();
  const file = first(input, 'file_path', 'path', 'Path', 'AbsolutePath', 'TargetFile', 'filePath', 'FilePath', 'notebook_path');
  const cmd = first(input, 'command', 'CommandLine', 'cmd');
  const pattern = first(input, 'pattern', 'Query', 'query', 'SearchPattern');
  const dir = first(input, 'DirectoryPath', 'directory', 'dir');
  const url = first(input, 'url', 'Url', 'URL');

  if (/^(read|view_file|read_file|view_code_item)$/i.test(n) && file) return `Read ${clip(rel(file))}`;
  if (/^(write|write_to_file|create_file)$/i.test(n) && file) return `Wrote ${clip(rel(file))}`;
  if (/^(edit|multiedit|replace_file_content|multi_replace_file_content|notebookedit)$/i.test(n) && file) return `Edited ${clip(rel(file))}`;
  if (/^(bash|run_command|shell)$/i.test(n) && cmd) return `Ran ${clip(cmd.trim().split('\n')[0], 50)}`;
  if (/^(grep|grep_search|search)$/i.test(n) && pattern) return `Searched “${clip(pattern, 40)}”`;
  if (/^(glob|find_by_name)$/i.test(n) && pattern) return `Found files ${clip(pattern, 40)}`;
  if (/^(ls|list_dir)$/i.test(n)) {
    const d = rel(dir || file || '.');
    return !d || d === '.' || d === root || d === '' ? 'Listed project files' : `Listed ${clip(d)}`;
  }
  if (/^(websearch|search_web|google_search)$/i.test(n) && pattern) return `Searched the web for “${clip(pattern, 40)}”`;
  if (/^(webfetch|read_url_content|fetch)$/i.test(n) && url) {
    try { return `Fetched ${new URL(url).host}`; } catch { return `Fetched ${clip(url)}`; }
  }
  if (lower.startsWith('mcp__')) {
    const parts = n.split('__');
    return `${parts.slice(2).join(' ').replace(/_/g, ' ')} (${parts[1]})`;
  }
  const any = file || cmd || pattern || url || dir;
  const pretty = n.replace(/_/g, ' ');
  return any ? `${pretty[0].toUpperCase()}${pretty.slice(1)} ${clip(rel(any), 50)}` : pretty[0].toUpperCase() + pretty.slice(1);
}
