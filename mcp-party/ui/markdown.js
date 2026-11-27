// Safe, zero-dependency Markdown + code/diff highlighter for The Room.
// Always escapes raw HTML before applying block & inline formatting.

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function highlightCode(escapedCode, lang) {
  const l = (lang || '').toLowerCase();
  if (l === 'diff' || l === 'patch') {
    return escapedCode
      .split('\n')
      .map((line) => {
        if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${line}</span>`;
        if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${line}</span>`;
        return line;
      })
      .join('\n');
  }
  if (!['js', 'javascript', 'ts', 'typescript', 'json', 'py', 'python', 'sh', 'bash', 'css'].includes(l)) {
    return escapedCode;
  }
  // Lightweight single-pass tokenizer on already-escaped text
  const tokenRe = /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;|&#39;(?:\\.|[^&]|&(?!#39;))*?&#39;|`[^`]*`|\b(?:const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|import|export|from|default|class|extends|new|try|catch|finally|throw|def|elif|pass|with|as|True|False|None|true|false|null|undefined)\b|\b\d+(?:\.\d+)?\b)/g;
  return escapedCode.replace(tokenRe, (m) => {
    if (m.startsWith('//') || m.startsWith('/*') || (m.startsWith('#') && (l === 'py' || l === 'python' || l === 'sh' || l === 'bash'))) {
      return `<span class="tok-com">${m}</span>`;
    }
    if (m.startsWith('&quot;') || m.startsWith('&#39;') || m.startsWith('`')) {
      return `<span class="tok-str">${m}</span>`;
    }
    if (/^\d/.test(m)) return `<span class="tok-num">${m}</span>`;
    return `<span class="tok-kw">${m}</span>`;
  });
}

export function stripAttributionTags(str) {
  return String(str ?? '').replace(/\s*\[\[(claude|gemini|both)\]\]/gi, '');
}

function formatFileChip(rawUrl, projectRoot) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawUrl.replace(/^file:\/\//i, ''));
  } catch {
    decoded = rawUrl.replace(/^file:\/\//i, '');
  }
  const [filePath, hash] = decoded.split('#');
  const root = projectRoot ? projectRoot.replace(/\/+$/, '') + '/' : '';
  const rel = root && filePath.startsWith(root)
    ? filePath.slice(root.length)
    : filePath.split('/').pop() || filePath;
  let lineSuffix = '';
  if (hash) {
    const m = hash.match(/^L(\d+)(?:-L?(\d+))?$/i);
    if (m) lineSuffix = m[2] ? `:${m[1]}-${m[2]}` : `:${m[1]}`;
  }
  const display = `${rel}${lineSuffix}`;
  return `<button type="button" class="file-chip" title="${escapeHtml(decoded)} (click to copy)" data-copy-text="${escapeHtml(display)}">${escapeHtml(display)}</button>`;
}

function renderInline(escaped, opts = {}) {
  // Inline code first (protect its contents from bold/italic/attribution)
  const codes = [];
  let s = escaped.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codes.push(`<code>${code}</code>`) - 1;
    return `\u0000CODE${idx}\u0000`;
  });

  // Attribution tags [[claude]], [[gemini]], [[both]] (C3)
  s = s.replace(/\[\[(claude|gemini|both)\]\]/gi, (_, raw) => {
    const src = raw.toLowerCase();
    const label = src === 'both' ? 'Agreed by Claude & Gemini' : `From ${src[0].toUpperCase()}${src.slice(1)}`;
    return `<span class="attr-dot" data-src="${src}" title="${label}" aria-label="${label}"></span>`;
  });

  // file:// links -> compact code-style chip (browsers block file:// from http://)
  s = s.replace(/\[([^\]]+)\]\((file:\/\/[^\s)]+)\)/gi, (_, _label, url) => formatFileChip(url, opts.projectRoot));

  // Links [label](https://...) — only allow http(s)
  const links = [];
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    const idx = links.push(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`) - 1;
    return `\u0000LINK${idx}\u0000`;
  });
  // Autolink bare https:// URLs
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s)<]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
  s = s.replace(/\u0000LINK(\d+)\u0000/g, (_, i) => links[Number(i)]);
  // Bold & italic
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

  return s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codes[Number(i)]);
}

export function renderMarkdown(md, opts = {}) {
  if (!md) return '';
  const text = String(md).replace(/\r\n?/g, '\n');

  // Split out fenced code blocks first so their contents stay verbatim
  const blocks = [];
  const fenceRe = /```([A-Za-z0-9_+-]*)\n([\s\S]*?)(?:```|$)/g;
  let last = 0;
  let m;
  while ((m = fenceRe.exec(text)) !== null) {
    if (m.index > last) blocks.push({ type: 'md', text: text.slice(last, m.index) });
    blocks.push({ type: 'code', lang: m[1] || '', code: m[2].replace(/\n$/, '') });
    last = fenceRe.lastIndex;
  }
  if (last < text.length) blocks.push({ type: 'md', text: text.slice(last) });

  return blocks
    .map((b) => {
      if (b.type === 'code') {
        const escaped = escapeHtml(b.code);
        const highlighted = highlightCode(escaped, b.lang);
        const label = escapeHtml(b.lang || 'text');
        return `<div class="code-block"><div class="code-head"><span>${label}</span><button type="button" class="code-copy" data-copy>Copy</button></div><pre><code>${highlighted}</code></pre></div>`;
      }
      return renderProse(b.text, opts);
    })
    .join('');
}

function renderProse(chunk, opts = {}) {
  const lines = chunk.split('\n');
  const out = [];
  let inUl = false;
  let inOl = false;
  let para = [];

  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${renderInline(escapeHtml(para.join('\n')), opts).replace(/\n/g, '<br>')}</p>`);
      para = [];
    }
  };
  const closeLists = () => {
    if (inUl) { out.push('</ul>'); inUl = false; }
    if (inOl) { out.push('</ol>'); inOl = false; }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    if (!line.trim()) {
      flushPara();
      closeLists();
      continue;
    }
    // Pipe table: header row followed by |---| separator row
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      flushPara();
      closeLists();
      const splitRow = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const headers = splitRow(line);
      i++; // skip separator
      const rows = [];
      while (i + 1 < lines.length && lines[i + 1].includes('|') && lines[i + 1].trim()) {
        rows.push(splitRow(lines[++i]));
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(escapeHtml(h), opts)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${renderInline(escapeHtml(c), opts)}</td>`).join('')}</tr>`).join('')}</tbody>`;
      out.push(`<table>${thead}${tbody}</table>`);
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      flushPara();
      closeLists();
      const lvl = h[1].length;
      out.push(`<h${lvl}>${renderInline(escapeHtml(h[2]), opts)}</h${lvl}>`);
      continue;
    }
    if (line.startsWith('> ')) {
      flushPara();
      closeLists();
      out.push(`<blockquote>${renderInline(escapeHtml(line.slice(2)), opts)}</blockquote>`);
      continue;
    }
    const ul = line.match(/^\s*[-*]\s+(.*)$/);
    if (ul) {
      flushPara();
      if (inOl) { out.push('</ol>'); inOl = false; }
      if (!inUl) { out.push('<ul>'); inUl = true; }
      out.push(`<li>${renderInline(escapeHtml(ul[1]), opts)}</li>`);
      continue;
    }
    const ol = line.match(/^\s*\d+\.\s+(.*)$/);
    if (ol) {
      flushPara();
      if (inUl) { out.push('</ul>'); inUl = false; }
      if (!inOl) { out.push('<ol>'); inOl = true; }
      out.push(`<li>${renderInline(escapeHtml(ol[1]), opts)}</li>`);
      continue;
    }
    closeLists();
    para.push(line);
  }
  flushPara();
  closeLists();
  return out.join('');
}
