import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { marked } from 'marked';

const require = createRequire(import.meta.url);

// Match each span just once, so a URL inside code cannot be masked twice.
const literalSpans = new RegExp([
  /(?<![\\`])(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/.source,          // matching code delimiters
  /<[a-z][\w:-]*\s+[^<>\n]*=[^<>\n]*>/.source,                // attributes on HTML tags
  /(?<=\]\()(?:[^()\n]|\([^()\n]*\))+(?=\))/.source,           // Markdown destination
  /https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef]+/.source,  // automatic links
].join('|'), 'gi');

function protectRanges(line) {
  return line.replace(/(?<=\d)~(?=\d)/g, '\\~');
}

function plainHeadingText(text) {
  return String(text)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\\([\\`*_[\]{}()#+\-.!])/g, '$1')
    .trim();
}

export function createHeadingIdFactory(reserved = []) {
  const used = new Set(reserved);
  const counts = new Map();
  return (text) => {
    const slug = plainHeadingText(text).normalize('NFKC').toLowerCase()
      .replace(/&(?:[a-z0-9]+|#\d+|#x[a-f0-9]+);/gi, ' ')
      .replace(/[^\p{L}\p{N}\s_-]/gu, '').trim()
      .replace(/[\s_]+/g, '-').replace(/-+/g, '-') || 'section';
    let n = counts.get(slug) || 1;
    let id = slug;
    while (used.has(id)) id = slug + '-' + (++n);
    counts.set(slug, n);
    used.add(id);
    return id;
  };
}

// One source lexer pass serves the title, manual TOC detection and render queue.
function outline(source, options, stats, lines) {
  const tokens = marked.lexer(source, { gfm: true });
  const headings = [];
  const h1 = tokens.find(t => t.type === 'heading' && t.depth === 1);
  let index = 0;
  marked.walkTokens(tokens, token => {
    if (token.type === 'heading') {
      headings.push({ level: token.depth, rawText: token.text, text: plainHeadingText(token.text) });
      if (token === h1) index = headings.length;
    }
  });
  const title = headings.find(h => h.level === 1)?.text || '';
  const present = headings.some(h => h.level <= 3 && /^(目录|Table of Contents|TOC)$/i.test(h.text));
  stats.headingCount = headings.length;
  stats.tocAdded = !present && (options.toc === 'on' || (options.toc === 'auto' && stats.lineCount > 500));
  stats.tocPresent = present || stats.tocAdded;
  const nextId = createHeadingIdFactory(stats.tocAdded ? ['md2pdf-toc'] : []);
  const queue = headings.map(h => ({ ...h, id: nextId(h.text) }));
  // Track actual block positions, including Setext titles and indented code.
  const indented = new Set();
  let insertAt = 0;
  if ((stats.tocAdded && h1) || tokens.some(t => t.codeBlockStyle === 'indented')) {
    let cursor = 0;
    let row = 0;
    for (const token of tokens) {
      const start = source.indexOf(token.raw, cursor);
      if (start < 0) continue;
      row += source.slice(cursor, start).split('\n').length - 1;
      const count = token.raw.trimEnd().split('\n').length;
      if (token === h1) insertAt = row + count;
      if (token.codeBlockStyle === 'indented') {
        for (let j = 0; j < count; j++) indented.add(row + j);
      }
      cursor = start + token.raw.length;
      row += token.raw.split('\n').length - 1;
    }
  }
  if (!stats.tocAdded) return { title, queue, indented };
  // Keep a short introductory quote with the title.
  while (insertAt < lines.length && (!lines[insertAt].trim() || /^>(?!\s*#)/.test(lines[insertAt]))) insertAt++;
  const items = queue.filter((h, i) => h.level <= 3 && i !== index - 1)
    .map(h => '  '.repeat(Math.max(0, h.level - 2)) +
      '- [' + h.text.replace(/([\\[\]])/g, '\\$1') + '](#' + encodeURIComponent(h.id) + ')');
  stats.tocLinkCount = items.length;
  queue.splice(index, 0, { level: 2, rawText: '目录', text: '目录', id: 'md2pdf-toc' });
  return { title, queue, indented, insertAt, toc: '\n## 目录\n\n' + (items.join('\n') || '- 暂无可列出的章节') + '\n\n---\n' };
}

// Match strong delimiters in order. A closing ** and the next opening ** never
// form a repair pair. Unpaired or ambiguous delimiters are left for review.
function repairLine(line, lineNumber, enabled, stats) {
  let result = enabled ? protectRanges(line) : line;
  if (!result.includes('**')) {
    if (result !== line) stats.repairLines.push(lineNumber);
    return result;
  }
  const markers = [...result.matchAll(/(?<![\\*])\*\*(?!\*)/g)];
  if (markers.length % 2) {
    stats.remainingStrongSpacing.push(lineNumber);
  } else if (markers.length) {
    const pieces = [];
    let start = 0;
    for (let i = 0; i < markers.length; i += 2) {
      const left = markers[i].index;
      const right = markers[i + 1].index;
      const inner = result.slice(left + 2, right);
      const content = inner.trim();
      const word = /[\p{L}\p{N}]/u;
      const punctuation = /[，。！？；：、,.!?;:（）「」『』《》【】“”‘’]/;
      const sticky = (word.test(result[left - 1] || '') && punctuation.test(content[0])) ||
        (punctuation.test(content.at(-1)) && word.test(result[right + 2] || ''));
      if (content === inner && !sticky) continue;
      if (!enabled || !content || content.includes('|') || content.includes('**') ||
          (/\d\s*$/.test(result.slice(0, left)) && /^\s*\d/.test(result.slice(right + 2)))) {
        if (stats.remainingStrongSpacing.at(-1) !== lineNumber) stats.remainingStrongSpacing.push(lineNumber);
        continue;
      }
      pieces.push(result.slice(start, left), sticky ? '<strong>' + content + '</strong>' : '**' + content + '**');
      start = right + 2;
    }
    if (start) result = pieces.join('') + result.slice(start);
  }
  if (result !== line) stats.repairLines.push(lineNumber);
  return result;
}

function looksLikeInlineMath(value) {
  if (!value || value.trim() !== value) return false;
  return /[\\_^{}=<>+*/]/.test(value) ||
    /^[A-Za-z][A-Za-z0-9,]{0,11}$/.test(value) ||
    /^[A-Za-z0-9]+\s*[+\-×÷=<>]\s*[A-Za-z0-9]+$/.test(value);
}

function mathHtml(expression, display) {
  const source = expression.trim();
  try {
    const html = require('katex').renderToString(source, {
      displayMode: display, throwOnError: true, strict: 'ignore', trust: false, output: 'htmlAndMathml',
    });
    return display ? '<div class="math-block">' + html + '</div>' : '<span class="math-inline">' + html + '</span>';
  } catch (error) {
    throw new Error('KaTeX ' + (display ? '块' : '行内') + '公式解析失败：' + source.slice(0, 160) + '\n' + error.message);
  }
}

export function restoreMathInHtml(html, replacements) {
  if (!replacements.length) return html;
  const lookup = new Map(replacements.map(item => [item.token, item]));
  return html.replace(/<p>\s*(MD2PDFMATH[A-F0-9]+TOKEN)\s*<\/p>|MD2PDFMATH[A-F0-9]+TOKEN/g,
    (all, wrapped) => {
      const entry = lookup.get(wrapped || all);
      if (!entry) return all;
      return wrapped && !entry.display ? all.replace(wrapped, () => entry.html) : entry.html;
    });
}

export function prepareMarkdown(source, options = {}) {
  const normalized = source.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const stats = {
    lineCount: lines.length, headingCount: 0, fencedBlockCount: 0, mermaidCount: 0,
    displayMathCount: 0, inlineMathCount: 0, tocAdded: false, tocPresent: false,
    tocLinkCount: 0, repairCount: 0, repairLines: [], remainingStrongSpacing: [],
  };
  const { title, queue, indented, insertAt, toc } = outline(normalized, options, stats, lines);
  // Mask each line separately so diagnostics always refer to the original source.
  const nonce = randomBytes(10).toString('hex').toUpperCase();
  const prefix = 'MD2PDFKEEP' + nonce;
  const hidden = [];
  const hide = value => value.split('\n').map(line => {
    const key = prefix + hidden.length + 'TOKEN';
    hidden.push(line);
    return key;
  }).join('\n');
  let fence;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const body = line.replace(/^(?: {0,3}>[ \t]?)+/, '');
    if (fence) {
      if (fence.close.test(body)) fence = null;
      lines[i] = hide(line);
      continue;
    }
    if (indented.has(i)) {
      lines[i] = hide(line);
      continue;
    }
    const match = body.match(/^ {0,3}(?:(?:[-+*]|\d{1,9}[.)]) +)?(`{3,}|~{3,})(.*)$/);
    if (!match || (match[1][0] === '`' && match[2].includes('`'))) continue;
    const marker = match[1];
    const indent = Math.max(3, body.indexOf(marker));
    fence = { first: i + 1, close: new RegExp('^ {0,' + indent + '}' + marker[0] + '{' + marker.length + ',}[ \\t]*$') };
    stats.fencedBlockCount++;
    if (/^\s*mermaid(?:\s|$)/i.test(match[2])) stats.mermaidCount++;
    lines[i] = hide(line);
  }
  if (fence) throw new Error('第 ' + fence.first + ' 行开始的代码围栏未闭合');

  const extra = toc ? toc.split('\n') : [];
  if (toc) lines.splice(insertAt, 0, ...extra);
  let text = lines.join('\n');
  text = text.replace(literalSpans, value => value.includes(prefix) ? value : hide(value));
  const mathReplacements = [];
  if (options.math !== 'off' && text.includes('$')) {
    const formula = (expression, display) => {
      const token = 'MD2PDFMATH' + nonce + mathReplacements.length + 'TOKEN';
      mathReplacements.push({ token, display, html: mathHtml(expression, display) });
      if (display) stats.displayMathCount++;
      else stats.inlineMathCount++;
      return token;
    };
    text = text.replace(/(?<!\\)\$\$([\s\S]*?)(?<!\\)\$\$/g, (all, expression) => {
      if (expression.includes(prefix)) throw new Error('块公式不能跨越代码区域');
      const key = prefix + hidden.length + 'TOKEN';
      hidden.push('\n\n' + formula(expression, true) + '\n\n');
      return key + all.replace(/[^\n]/g, '');
    });
    if (/(?<!\\)\$\$/.test(text)) throw new Error('检测到未配对的 $$ 数学公式分隔符');
    text = text.replace(/(?<![\\$])\$(?=[^\s$])([^$\n]*?[^\s$])(?<!\\)\$/g, (all, expression) =>
      !expression.includes(prefix) && looksLikeInlineMath(expression) ? formula(expression, false) : all);
  }
  const output = text.split('\n').map((line, i) => {
    if (toc && i >= insertAt && i < insertAt + extra.length) return protectRanges(line);
    const originalLine = toc && i >= insertAt ? i + 1 - extra.length : i + 1;
    return repairLine(line, originalLine, options.repairMarkdown !== 'off', stats);
  });
  stats.repairCount = stats.repairLines.length;
  const markdown = output.join('\n').replace(new RegExp(prefix + '(\\d+)TOKEN', 'g'), (_, id) => hidden[id]);
  return { markdown, mathReplacements, stats, headingRenderQueue: queue, title };
}
