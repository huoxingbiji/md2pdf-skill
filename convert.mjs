#!/usr/bin/env node

import { realpathSync, existsSync, readFileSync, statSync } from 'node:fs';
import { createHeadingIdFactory, prepareMarkdown, restoreMathInHtml } from './scripts/markdown.mjs';
import { selectProfile, pageSettings, layoutCss, layoutPage } from './scripts/layout.mjs';
import { deliver, sourceSnapshot } from './scripts/delivery.mjs';
import http from 'http';
import crypto from 'crypto';
import { createRequire } from 'module';
import { basename, dirname, extname, join, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { marked } from 'marked';
import puppeteer from 'puppeteer';

const require = createRequire(import.meta.url);
const SKILL_DIR = dirname(fileURLToPath(import.meta.url));

const CONFIG = {
  fonts: {
    body: '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", "Helvetica Neue", Arial, sans-serif',
    code: '"Cascadia Code", "Fira Code", "JetBrains Mono", Consolas, monospace',
  },
  colors: {
    primary: '#1b4965',
    primaryLight: '#bee988',
    text: '#1a1a1a',
    textLight: '#334155',
    codeBg: '#1e293b',
    codeText: '#e2e8f0',
    tableHeader: '#1b4965',
    tableHeaderText: '#ffffff',
    tableBorder: '#cbd5e1',
    tableRowEven: '#f8fafc',
    blockquoteBg: '#f0f7fb',
    blockquoteBorder: '#1b4965',
    headingBorder: '#bee988',
  },
  mermaid: {
    theme: 'base',
    fontSize: '14px',
    nodeSpacing: 34,
    rankSpacing: 44,
  },
};

// The switch list, accepted values, defaults and --help share one definition.
const switches = {
  profile: ['auto','business','technical','simple'],
  orientation: ['auto','portrait'],
  'chapter-pages': false, 'review-dir': '', 'publish-reviewed': '',
  qa: ['strict','off'], verbose: false,
  toc: ['off','on','auto'], highlight: ['auto','off'], math: ['auto','off'],
  'repair-markdown': ['safe','off'], diagram: ['auto','normal','full-page'],
  'date-folder': false, watermark: '', 'watermark-opacity': 0.12,
  'watermark-angle': -35, 'owner-password-env': '', 'header-footer': ['on','off'],
};
const keyFor = name => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());

function printUsage() {
  console.log('用法：node convert.mjs <input.md> [output.pdf] [options]');
  for (const [name, spec] of Object.entries(switches)) {
    const value = Array.isArray(spec) ? spec.join('|') : spec === false ? '' : '<value>';
    console.log('  --' + name + ' ' + value);
  }
  console.log('用 --review-dir 生成预览，复核后用 --publish-reviewed 指定预览目录交付。');
}

function parseArgs(argv) {
  const options = Object.fromEntries(Object.entries(switches)
    .map(([name, spec]) => [keyFor(name), Array.isArray(spec) ? spec[0] : spec]));
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    if (arg === '--help') return { help: true, positional, options };
    const eq = arg.indexOf('=');
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    if (!Object.hasOwn(switches, name)) throw new Error('未知选项：--' + name);
    const spec = switches[name];
    if (spec === false) {
      if (eq >= 0) throw new Error('--' + name + ' 无需参数');
      options[keyFor(name)] = true;
      continue;
    }
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    if (value == null || value.startsWith('--')) throw new Error('--' + name + ' 缺少参数');
    if (!value.trim()) throw new Error('--' + name + ' 参数不能为空');
    if (Array.isArray(spec) && !spec.includes(value)) {
      throw new Error('--' + name + ' 必须是 ' + spec.join('、'));
    }
    options[keyFor(name)] = typeof spec === 'number' ? Number(value) : value;
  }
  if (options.reviewDir && (options.publishReviewed || options.qa === 'off')) {
    throw new Error('--review-dir 不能和 --publish-reviewed 或 --qa off 同用');
  }
  if (!Number.isFinite(options.watermarkOpacity) || options.watermarkOpacity < 0 || options.watermarkOpacity > 1) {
    throw new Error('--watermark-opacity 必须在 0 到 1 之间');
  }
  if (!Number.isFinite(options.watermarkAngle) || options.watermarkAngle < -180 || options.watermarkAngle > 180) {
    throw new Error('--watermark-angle 必须在 -180 到 180 之间');
  }
  if (options.publishReviewed && (options.watermark || options.ownerPasswordEnv || options.qa === 'off')) {
    throw new Error('交付已复核文件时不能再指定水印、保护或跳过质检');
  }
  if (positional.some(arg => !arg.trim())) throw new Error('输入和输出路径不能为空');
  if (positional.length > 2) throw new Error('位置参数过多');
  return { help: false, positional, options };
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function todayLocal() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function loadKatexCss() {
  const KATEX_DIST_DIR = dirname(require.resolve('katex'));
  const cssPath = join(KATEX_DIST_DIR, 'katex.min.css');
  return readFileSync(cssPath, 'utf8').replace(
    /url\(fonts\/([^\)]+)\)/g,
    "url('/__katex/fonts/$1')",
  );
}

const LANGUAGE_ALIASES = {
  csharp: 'csharp',
  'c#': 'csharp',
  cs: 'csharp',
  docker: 'dockerfile',
  html: 'xml',
  js: 'javascript',
  jsx: 'javascript',
  md: 'markdown',
  ps1: 'powershell',
  py: 'python',
  sh: 'bash',
  shell: 'bash',
  ts: 'typescript',
  tsx: 'typescript',
  yml: 'yaml',
};

const AUTO_DETECT_LANGUAGES = [
  'javascript', 'typescript', 'python', 'java', 'csharp', 'cpp',
  'sql', 'json', 'bash', 'powershell', 'yaml', 'xml', 'css',
  'markdown', 'go', 'rust', 'ruby', 'php', 'kotlin', 'swift',
];

function normalizeLanguage(value) {
  const language = String(value || '').trim().toLowerCase();
  return LANGUAGE_ALIASES[language] || language;
}

function safeLanguageClass(value) {
  return String(value || 'text').toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'text';
}

function highlightCode(text, requestedLanguage, enabled) {
  const plain = { html: escapeHtml(text), language: requestedLanguage || 'text', highlighted: false, autoDetected: false };
  if (!enabled) return plain;

  const hljs = require('highlight.js');
  const normalized = normalizeLanguage(requestedLanguage);
  if (normalized) {
    if (!hljs.getLanguage(normalized)) return { ...plain, unknownLanguage: requestedLanguage };
    const result = hljs.highlight(text, { language: normalized, ignoreIllegals: true });
    return { html: result.value, language: result.language || normalized, highlighted: true, autoDetected: false };
  }

  const compactLength = text.replace(/\s+/g, '').length;
  if (compactLength < 24 || text.length > 50000) return plain;
  const result = hljs.highlightAuto(text, AUTO_DETECT_LANGUAGES);
  if (!result.language || result.relevance < 4) return plain;
  return { html: result.value, language: result.language, highlighted: true, autoDetected: true };
}

function generateHtml(prepared, title, options, nonce) {
  const renderer = new marked.Renderer();
  const headingQueue = prepared.headingRenderQueue.slice();
  const fallbackHeadingId = createHeadingIdFactory(headingQueue.map(h => h.id));
  const highlightStats = {
    codeBlockCount: 0,
    highlightedCodeBlocks: 0,
    autoDetectedCodeBlocks: 0,
    plainCodeBlocks: 0,
    languages: {},
    unknownLanguages: [],
  };

  renderer.heading = function ({ tokens, depth, text }) {
    const heading = headingQueue.shift();
    const id = heading?.id || fallbackHeadingId(text || this.parser.parseInline(tokens));
    return `<h${depth} id="${escapeHtml(id)}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
  };

  renderer.code = function ({ text, lang }) {
    const info = String(lang || '').trim();
    const parts = info.split(/\s+/).filter(Boolean);
    if ((parts[0] || '').toLowerCase() === 'mermaid') {
      const requested = parts.includes('full-page') ? 'full-page' : (parts.includes('normal') ? 'normal' : 'auto');
      return `<div class="mermaid" data-layout="${requested}">${escapeHtml(text)}</div>`;
    }
    highlightStats.codeBlockCount += 1;
    const highlighted = highlightCode(text, parts[0] || '', options.highlight === 'auto');
    if (highlighted.highlighted) {
      highlightStats.highlightedCodeBlocks += 1;
      if (highlighted.autoDetected) highlightStats.autoDetectedCodeBlocks += 1;
      highlightStats.languages[highlighted.language] = (highlightStats.languages[highlighted.language] || 0) + 1;
    } else {
      highlightStats.plainCodeBlocks += 1;
    }
    if (highlighted.unknownLanguage && !highlightStats.unknownLanguages.includes(highlighted.unknownLanguage)) {
      highlightStats.unknownLanguages.push(highlighted.unknownLanguage);
    }
    const displayLanguage = highlighted.language || parts[0] || 'text';
    const languageClass = safeLanguageClass(displayLanguage);
    const highlightedClass = highlighted.highlighted ? ' code-highlighted' : '';
    return `<pre class="code-block${highlightedClass}" data-language="${escapeHtml(displayLanguage)}"><code class="hljs language-${languageClass}">${highlighted.html}</code></pre>`;
  };

  let htmlBody = marked.parse(prepared.markdown, { renderer, gfm: true, breaks: false });
  htmlBody = restoreMathInHtml(htmlBody, prepared.mathReplacements);
  const mermaidJs = prepared.stats.mermaidCount ? readFileSync(join(SKILL_DIR, 'mermaid.min.js'), 'utf8') : '';
  const katexCss = prepared.mathReplacements.length ? loadKatexCss() : '';

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(title)}</title>
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'nonce-${nonce}'">
  <style>${katexCss}</style>
  <style>
    * { box-sizing: border-box; }
    * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    html, body { width: 100%; }
    body {
      font-family: ${CONFIG.fonts.body};
      font-size: 11pt;
      line-height: 1.7;
      color: ${CONFIG.colors.text};
      margin: 0;
      padding: 0;
      overflow-wrap: break-word;
    }
    h1, h2, h3, h4 { break-after: avoid-page; page-break-after: avoid; }
    h1 {
      font-size: 20pt; font-weight: 700; color: #0d1b2a;
      border-bottom: 3px solid ${CONFIG.colors.primary};
      padding-bottom: 8px; margin: 24px 0 16px;
    }
    h2 {
      font-size: 16pt; font-weight: 700; color: ${CONFIG.colors.primary};
      border-bottom: 2px solid ${CONFIG.colors.headingBorder};
      padding-bottom: 6px; margin: 20px 0 12px;
    }
    h3 { font-size: 13pt; font-weight: 600; color: #274c77; margin: 16px 0 10px; }
    h4 { font-size: 12pt; font-weight: 600; color: #415a77; margin: 14px 0 8px; }
    a { color: ${CONFIG.colors.primary}; text-decoration: none; }
    a[href^="#"] { border-bottom: 1px dotted #94a3b8; }
    #md2pdf-toc + ul {
      padding: 12px 18px 12px 34px; margin: 10px 0 18px;
      background: #f8fafc; border: 1px solid #dbe5ee; border-radius: 6px;
    }
    #md2pdf-toc + ul li { margin: 5px 0; }
    #md2pdf-toc + ul a { font-weight: 500; }
    p { margin: 6px 0; text-align: justify; orphans: 3; widows: 3; }
    blockquote {
      border-left: 4px solid ${CONFIG.colors.blockquoteBorder};
      background: ${CONFIG.colors.blockquoteBg}; color: ${CONFIG.colors.textLight};
      margin: 12px 0; padding: 10px 16px; font-style: italic;
    }
    blockquote p { margin: 4px 0; }
    table {
      border-collapse: collapse; width: 100%; margin: 12px 0;
      font-size: 10pt; break-inside: auto; page-break-inside: auto;
      table-layout: auto;
    }
    thead { display: table-header-group; background: ${CONFIG.colors.tableHeader}; color: ${CONFIG.colors.tableHeaderText}; }
    tfoot { display: table-footer-group; }
    tr { break-inside: avoid; page-break-inside: avoid; }
    th { padding: 8px 10px; text-align: left; font-weight: 600; border: 1px solid ${CONFIG.colors.tableHeader}; }
    td { padding: 7px 10px; border: 1px solid ${CONFIG.colors.tableBorder}; vertical-align: top; overflow-wrap: anywhere; }
    tbody tr:nth-child(even) { background: ${CONFIG.colors.tableRowEven}; }
    pre {
      background: ${CONFIG.colors.codeBg}; color: ${CONFIG.colors.codeText};
      padding: 12px 16px; border-radius: 6px; font-size: 9.5pt;
      line-height: 1.5; margin: 10px 0; white-space: pre-wrap;
      overflow-wrap: anywhere; word-break: break-word; break-inside: auto;
    }
    pre.code-block { position: relative; padding-top: 30px; }
    pre.code-block::before {
      content: attr(data-language); position: absolute; top: 7px; right: 12px;
      color: #94a3b8; font-family: ${CONFIG.fonts.code}; font-size: 7.5pt;
      font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase;
    }
    pre.code-block code.hljs { display: block; padding: 0; color: ${CONFIG.colors.codeText}; background: transparent; }
    .hljs-comment, .hljs-quote { color: #94a3b8; font-style: italic; }
    .hljs-keyword, .hljs-selector-tag, .hljs-literal, .hljs-section, .hljs-link { color: #f472b6; }
    .hljs-string, .hljs-title, .hljs-name, .hljs-type, .hljs-attribute, .hljs-symbol,
    .hljs-bullet, .hljs-addition, .hljs-variable, .hljs-template-tag, .hljs-template-variable { color: #86efac; }
    .hljs-number, .hljs-meta, .hljs-built_in, .hljs-builtin-name, .hljs-params { color: #fbbf24; }
    .hljs-function .hljs-title, .hljs-title.function_, .hljs-title.class_ { color: #7dd3fc; }
    .hljs-regexp, .hljs-selector-id, .hljs-selector-class { color: #c4b5fd; }
    .hljs-operator, .hljs-punctuation { color: #cbd5e1; }
    .hljs-deletion { color: #fca5a5; }
    .hljs-emphasis { font-style: italic; }
    .hljs-strong { font-weight: 700; }
    code { font-family: ${CONFIG.fonts.code}; }
    p code, li code, td code {
      background: #f1f5f9; color: #be185d; padding: 1px 5px;
      border-radius: 3px; font-size: 9.5pt; overflow-wrap: anywhere;
    }
    ul, ol { padding-left: 24px; margin: 6px 0; }
    li { margin: 3px 0; }
    hr { border: 0; border-top: 2px solid #e2e8f0; margin: 20px 0; }
    img { max-width: 100%; height: auto; break-inside: avoid; }
    .keep-together { break-inside: avoid !important; page-break-inside: avoid !important; }
    .keep-with-next { break-after: avoid-page !important; page-break-after: avoid !important; }
    .math-block {
      display: flex; justify-content: center; align-items: center;
      margin: 12px 0; padding: 4px 0; max-width: 100%;
      overflow: visible; break-inside: avoid; page-break-inside: avoid;
    }
    .math-block .katex-display { margin: 0; max-width: 100%; }
    .math-inline { white-space: nowrap; }
    .katex { font-size: 1.02em; }
    .mermaid {
      display: flex; justify-content: center; align-items: center;
      width: 100%; margin: 16px 0; break-inside: avoid;
      page-break-inside: avoid; overflow: visible;
    }
    .mermaid svg { width: 100%; max-width: 100% !important; height: auto; max-height: 190mm !important; }
    .mermaid-full-page {
      min-height: 220mm; margin: 0; padding: 4mm 0;
      break-before: page; page-break-before: always;
      break-after: page; page-break-after: always;
    }
    .mermaid-full-page svg { max-height: 218mm !important; }
    .mermaid-landscape {
      page: md2pdf-landscape;
      min-height: 164mm;
      padding: 2mm 0;
    }
    .mermaid-landscape svg { max-height: 160mm !important; }
    .mermaid-render-error {
      color: #991b1b; border: 2px solid #dc2626; background: #fef2f2;
      padding: 12px; white-space: pre-wrap;
    }
    ${layoutCss(options.profile)}
    ${options.chapterPages ? `
      body > h2.md2-chapter:first-of-type { break-before: auto; }
      body > hr:has(+h2) { margin: 4px 0; border: none; height: 0; }
      body { font-size: 10.65pt; line-height: 1.6; }
      p { margin: 6px 0; }
      blockquote { margin: 7px 0; padding: 6px 12px; }
      blockquote p { margin: 3px 0; }
    ` : ''}
  </style>
</head>
<body>
${htmlBody}

${mermaidJs ? `<script nonce="${nonce}">${mermaidJs}</script>
<script nonce="${nonce}">
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: '${CONFIG.mermaid.theme}',
    themeVariables: {
      primaryColor: '${CONFIG.colors.primaryLight}',
      primaryTextColor: '#0d1b2a',
      primaryBorderColor: '${CONFIG.colors.primary}',
      lineColor: '#415a77',
      secondaryColor: '#f0f7fb',
      tertiaryColor: '#ffffff',
      fontSize: '${CONFIG.mermaid.fontSize}',
      fontFamily: ${JSON.stringify(CONFIG.fonts.body)}
    },
    flowchart: {
      htmlLabels: true,
      curve: 'basis',
      padding: 15,
      nodeSpacing: ${CONFIG.mermaid.nodeSpacing},
      rankSpacing: ${CONFIG.mermaid.rankSpacing},
      useMaxWidth: true
    }
  });

  window.__MD2PDF_RENDER_STATE__ = { done: false, errors: [], mermaidCount: 0, svgCount: 0 };
  (async () => {
    const state = window.__MD2PDF_RENDER_STATE__;
    const diagrams = Array.from(document.querySelectorAll('.mermaid'));
    state.mermaidCount = diagrams.length;
    for (let index = 0; index < diagrams.length; index += 1) {
      const diagram = diagrams[index];
      diagram.__md2Source = diagram.textContent;
      try {
        if (typeof mermaid.run === 'function') {
          await mermaid.run({ nodes: [diagram], suppressErrors: false });
        } else {
          await mermaid.init(undefined, diagram);
        }
        const svg = diagram.querySelector('svg');
        if (!svg) throw new Error('Mermaid 未生成 SVG');
        state.svgCount += 1;

      } catch (error) {
        state.errors.push('图表 ' + (index + 1) + ': ' + (error && error.message ? error.message : String(error)));
        diagram.classList.add('mermaid-render-error');
      }
    }
    state.done = true;
  })();
</script>
` : ''}
</body>
</html>`;
  return { html, highlightStats };
}

const MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

function pathInside(root, candidate) {
  const rootResolved = resolve(root);
  const candidateResolved = resolve(candidate);
  return candidateResolved === rootResolved || candidateResolved.startsWith(`${rootResolved}${sep}`);
}

function sendFile(res, root, relativePath, resources) {
  try {
    const candidate = resolve(root, relativePath);
    const type = MIME_TYPES[extname(candidate).toLowerCase()];
    if (!type || !pathInside(root, candidate) || !pathInside(realpathSync(root), realpathSync(candidate))) {
      res.writeHead(404); res.end(); return;
    }
    const data = readFileSync(candidate);
    if (resources) resources.set(candidate, crypto.createHash('sha256').update(data).digest('hex'));
    res.writeHead(200, { 'Content-Type': type });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
}

async function startServer(html, documentRoot, resources) {
  const server = http.createServer((req, res) => {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url || '/', 'http://127.0.0.1').pathname); }
    catch { res.writeHead(400); res.end(); return; }
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (pathname.startsWith('/__katex/fonts/')) {
      sendFile(res, join(dirname(require.resolve('katex')), 'fonts'), pathname.slice('/__katex/fonts/'.length));
      return;
    }
    sendFile(res, documentRoot, pathname.replace(/^\/+/, ''), resources);
  });
  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  return server;
}

function findBrowserExecutable() {
  const candidates = [process.env.MD2PDF_BROWSER];
  if (process.platform === 'win32') {
    if (process.env.ProgramFiles) {
      candidates.push(join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    if (process.env['ProgramFiles(x86)']) {
      candidates.push(join(process.env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    if (process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  try { candidates.push(puppeteer.executablePath()); } catch { /* use discovered system browser */ }
  const executable = candidates.filter(Boolean).find((candidate) => existsSync(candidate));
  if (!executable) {
    throw new Error('未找到 Chrome/Edge；可通过 MD2PDF_BROWSER 指定浏览器可执行文件');
  }
  return executable;
}

// Runs in Chromium after print styles, fonts and local assets have settled.
function collectManifest(wholeTables, tocLinkCount) {
  const all = selector => Array.from(document.querySelectorAll(selector));
  const tables = all('table');
  const links = all('a[href]').filter(a => !a.closest('.mermaid'));
  const textBlocks = [];
  for (const node of all('p,h1,h2,h3,h4,h5,h6,th,td,li')) {
    if (!node.getClientRects().length || node.closest('.mermaid,.katex,pre')) continue;
    // Nested lists and multi-paragraph cells must not double-count numbers.
    const copy = node.cloneNode(true);
    for (const child of copy.querySelectorAll('ul,ol,p,table,.katex,.mermaid,br')) child.replaceWith(' ');
    const text = copy.textContent.trim();
    if (!text) continue;
    const table = node.closest('table');
    textBlocks.push({ kind: node.matches('th,td') ? 'cell' : node.matches('li,p') ? node.localName : 'heading',
      text, table: table ? tables.indexOf(table) : null });
  }
  const broken = [];
  for (const anchor of links) {
    const href = anchor.getAttribute('href');
    if (!href.startsWith('#')) continue;
    try { if (!document.getElementById(decodeURIComponent(href.slice(1)))) broken.push(href); }
    catch { broken.push(href); }
  }
  if (broken.length) throw new Error('文内链接目标不存在：' + broken.join(', '));
  const diagrams = all('.mermaid');
  const invalid = diagrams.filter(el => !el.querySelector('svg'));
  if (invalid.length) throw new Error('未生成全部 Mermaid 图');
  return {
    textBlocks, wholeTables, tocLinkCount,
    externalLinks: links.map(a => a.getAttribute('href')).filter(href => /^https?:\/\//i.test(href)),
    codeLiterals: all('code').map(el => el.textContent),
    tableRows: tables.map(table => table.rows.length),
    imageCount: document.images.length,
    mermaidCount: diagrams.length,
    highlighted: all('pre.code-highlighted').length,
  };
}

async function generatePdf(generated, inputPath, path, title, options, stats) {
  const { profile, diagram, orientation, chapterPages } = options;
  const margins = pageSettings(profile);
  const width = Math.floor((210 - margins.left - margins.right) * 96 / 25.4);
  const height = Math.floor((297 - margins.top - margins.bottom) * 96 / 25.4);
  const assets = new Map();
  const server = await startServer(generated.html, dirname(inputPath), assets);
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: true, executablePath: findBrowserExecutable(),
      args: ['--disable-dev-shm-usage', '--font-render-hinting=none',
        ...(process.platform === 'linux' && (process.env.CI || process.getuid?.() === 0)
          ? ['--no-sandbox', '--disable-setuid-sandbox'] : [])],
    });
    const page = await browser.newPage();
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await page.emulateMediaType('print');
    await page.setRequestInterception(true);
    page.on('request', request => {
      const url = request.url();
      if (url.startsWith(origin + '/') || url.startsWith('data:') || url === 'about:blank') request.continue();
      else request.abort('blockedbyclient');
    });
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (stats.mermaidCount) {
      await page.waitForFunction(() => window.__MD2PDF_RENDER_STATE__?.done === true, { timeout: 45000 });
      const state = await page.evaluate(() => window.__MD2PDF_RENDER_STATE__);
      if (state.errors.length) throw new Error('Mermaid 渲染失败：' + state.errors.join('\n'));
      if (state.svgCount !== stats.mermaidCount) throw new Error('Mermaid SVG 数量与原文不符');
    }
    await page.evaluate(async () => {
      await Promise.all([document.fonts.ready, ...Array.from(document.images, async image => {
        image.loading = 'eager';
        try { await image.decode(); }
        catch { throw new Error('图片加载失败：' + (image.getAttribute('src') || '').slice(0, 160)); }
      })]);
    });
    const layout = await page.evaluate(layoutPage, { profile, width, height, diagram, orientation, chapterPages });
    if (layout.errors.length) throw new Error(layout.errors.join('\n'));
    const manifest = await page.evaluate(collectManifest, layout.wholeTables, stats.tocLinkCount);
    manifest.literalMath = options.math === 'off';
    if (manifest.highlighted !== generated.highlightStats.highlightedCodeBlocks) throw new Error('代码高亮数量不一致');
    const footer = '<div style="font:8.5pt Arial,Microsoft YaHei;color:#63798c;display:flex;justify-content:space-between;width:100%;padding:0 ' +
      margins.right + 'mm 0 ' + margins.left + 'mm"><span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:80%">' +
      escapeHtml(title) + '</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>';
    await page.pdf({
      path, format: 'A4', printBackground: true, preferCSSPageSize: true,
      displayHeaderFooter: options.headerFooter === 'on',
      margin: Object.fromEntries(Object.entries(margins).map(([k, v]) => [k, v + 'mm'])),
      headerTemplate: '<span></span>', footerTemplate: footer,
    });
    const resources = Array.from(assets, ([path, hash]) => ({ path, hash }));
    return { manifest, warnings: layout.warnings, profile, resources };
  } finally {
    try { if (browser) await browser.close(); }
    finally { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  }
}

async function main() {
  const { help, positional, options } = parseArgs(process.argv.slice(2));
  if (help || !positional.length) {
    printUsage();
    if (!help) process.exitCode = 1;
    return;
  }
  const input = resolve(positional[0]);
  if (extname(input).toLowerCase() !== '.md' || !statSync(input).isFile()) throw new Error('输入必须为 Markdown 文件');
  const outputDir = options.dateFolder ? join(dirname(input), todayLocal()) : dirname(input);
  const stem = basename(input, extname(input));
  const output = positional[1] ? resolve(positional[1]) : join(outputDir, stem + '.pdf');
  if (extname(output).toLowerCase() !== '.pdf') throw new Error('输出文件必须是 .pdf');
  const bytes = readFileSync(input);
  const source = sourceSnapshot(input, bytes);
  await deliver(source, output, options, async path => {
    const original = bytes.toString('utf8');
    const prepared = prepareMarkdown(original, options);
    const { stats } = prepared;
    options.profile = selectProfile(original, stats, options.profile);
    const title = prepared.title || stem;
    const generated = generateHtml(prepared, title, options, crypto.randomBytes(16).toString('base64'));
    if (options.verbose) console.log(JSON.stringify({ ...stats, ...generated.highlightStats, htmlBytes: Buffer.byteLength(generated.html) }));
    if (stats.remainingStrongSpacing.length) console.warn('请复核原文加粗标记，行号：' + stats.remainingStrongSpacing.join(', '));
    if (generated.highlightStats.unknownLanguages.length) console.warn('未识别语言，按原文展示：' + generated.highlightStats.unknownLanguages.join(', '));
    return generatePdf(generated, input, path, title, options, stats);
  });
}

main().catch(error => {
  console.error('错误：' + (error.message || String(error)));
  process.exitCode = 1;
});
