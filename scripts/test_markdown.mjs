import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { marked } from 'marked';
import { prepareMarkdown, restoreMathInHtml } from './markdown.mjs';

const require = createRequire(import.meta.url);
const htmlOf = prepared => restoreMathInHtml(marked.parse(prepared.markdown), prepared.mathReplacements);

test('plain text does not load KaTeX or repeatedly lex for the title and TOC', t => {
  const lexer = t.mock.method(marked, 'lexer');
  const prepared = prepareMarkdown('正文\n\n## Section\n', { toc: 'on' });
  assert.equal(lexer.mock.callCount(), 1);
  assert.equal(prepared.title, '');
  assert.equal(prepared.stats.tocLinkCount, 1);
  assert.equal(require.cache[require.resolve('katex')], undefined);
});

test('valid bold spans keep their whitespace, punctuation and intervening text', () => {
  const source = '**甲** 和 **乙**  **丙**，正文中**字段**正常。 **A（版本）**：**B**。';
  const prepared = prepareMarkdown(source);
  assert.equal(prepared.markdown, source);
  assert.deepEqual(prepared.stats.repairLines, []);
  assert.equal(htmlOf(prepared).match(/<strong>/g).length, 6);
});

test('safe repairs handle clear padding or CJK punctuation without adding spaces', () => {
  const source = '** 标题 **\n中文**「重点」筛选**，**业务说明： **实际结果\n**完成。**继续';
  const prepared = prepareMarkdown(source);
  assert.deepEqual(prepared.stats.repairLines, [1, 2, 3]);
  const html = htmlOf(prepared);
  assert.match(html, /<strong>标题<\/strong>/);
  assert.match(html, /中文<strong>「重点」筛选<\/strong>，<strong>业务说明：<\/strong>实际结果/);
  assert.match(html, /<strong>完成。<\/strong>继续/);
  assert.doesNotMatch(html, /\*\*/);
  assert.equal(prepareMarkdown(source, { repairMarkdown: 'off' }).markdown, source);
});

test('unpaired markers are reported on original lines and never closed by guessing', () => {
  const source = '# 标题\n\n~~~text\n** 忽略 **\n~~~\n\n**前言** 后面有**未闭合';
  const prepared = prepareMarkdown(source, { toc: 'on' });
  assert.deepEqual(prepared.stats.remainingStrongSpacing, [7]);
  assert.ok(prepared.markdown.endsWith('**前言** 后面有**未闭合'));
  assert.equal(prepared.stats.repairCount, 0);
});

test('numeric ranges render literally while explicit strikeout remains active', () => {
  const prepared = prepareMarkdown('1~5 与 8~10，~~删除~~，`1~5 和 8~10`');
  assert.match(htmlOf(prepared), /1~5 与 8~10，<del>删除<\/del>，<code>1~5 和 8~10<\/code>/);
  assert.equal(prepareMarkdown('1~5、8~10', { repairMarkdown: 'off' }).markdown, '1~5、8~10');
});

test('inline, multiline, variable-length and fenced code are literal', () => {
  const source = [
    '``含 ` ** 例 ** $n$``', '`下一行', '$factor$`', '',
    '````sql', '```', '$$ ** 未闭合', '````', '',
    '> ~~~mermaid full-page', '> graph LR', '> A --> B', '> ~~~',
    'MD2PDFFENCEDBLOCK0TOKEN MD2PDFINLINECODE0TOKEN',
  ].join('\n');
  const prepared = prepareMarkdown(source);
  assert.equal(prepared.markdown, source);
  assert.equal(prepared.stats.fencedBlockCount, 2);
  assert.equal(prepared.stats.mermaidCount, 1);
  assert.equal(prepared.mathReplacements.length, 0);
  assert.deepEqual(prepared.stats.remainingStrongSpacing, []);
  assert.throws(() => prepareMarkdown('first\n~~~sql\nx\n~~'), /第 2 行.*围栏未闭合/);
});

test('duplicate heading anchors, Setext headings and real title placement', () => {
  const source = '```text\n# 错误标题\n```\n\n**文档**\n===\n\n## 同名\n\n## 同名\n\n同名-2\n---\n\n## md2pdf-toc';
  const prepared = prepareMarkdown(source, { toc: 'on' });
  assert.equal(prepared.title, '文档');
  assert.ok(prepared.markdown.indexOf('## 目录') > prepared.markdown.indexOf('==='));
  const ids = prepared.headingRenderQueue.map(h => h.id);
  assert.deepEqual(ids, ['文档', 'md2pdf-toc', '同名', '同名-2', '同名-2-2', 'md2pdf-toc-2']);
  const links = [...htmlOf(prepared).matchAll(/href="#([^"]+)"/g)].map(m => decodeURIComponent(m[1]));
  assert.deepEqual(links, ids.slice(2));
  assert.equal(prepared.stats.tocLinkCount, 4);
});

test('automatic TOC respects length and accepts existing headings', () => {
  const short = '# Title\n## Section\n' + 'text\n'.repeat(497);
  assert.equal(prepareMarkdown(short, { toc: 'auto' }).stats.tocAdded, false);
  assert.equal(prepareMarkdown(short + 'more\n', { toc: 'auto' }).stats.tocAdded, true);
  const present = prepareMarkdown('## Table of Contents\n' + short, { toc: 'on' });
  assert.equal(present.stats.tocPresent, true);
  assert.equal(present.stats.tocAdded, false);
});

test('inline and display formulas preserve following bold labels and line numbers', () => {
  const source = '$P_i$ 与 $x+y$。\n\n$$\n\\frac{a}{b}\n$$\n\n**说明： **内容';
  const prepared = prepareMarkdown(source);
  const html = htmlOf(prepared);
  assert.deepEqual(prepared.stats.repairLines, [7]);
  assert.equal(prepared.stats.displayMathCount, 1);
  assert.equal(prepared.stats.inlineMathCount, 2);
  assert.equal(html.match(/class="katex"/g).length, 3);
  assert.match(html, /<strong>说明：<\/strong>内容/);
  assert.doesNotMatch(html, /MD2PDFMATH|<p>\s*<div class="math-block"/);
  assert.match(htmlOf(prepareMarkdown('$x$')), /<p><span class="math-inline">/);
});

test('math mode rejects unpaired or invalid input, honors off and ignores currency', () => {
  assert.throws(() => prepareMarkdown('$$x'), /未配对/);
  assert.throws(() => prepareMarkdown('$$\\notarealcommand$$'), /KaTeX 块公式解析失败/);
  assert.equal(prepareMarkdown('$$x', { math: 'off' }).markdown, '$$x');
  assert.equal(prepareMarkdown('价格 $20 和 $30，\\$x\\$').mathReplacements.length, 0);
  const literal = 'MD2PDFMATHDEADBEEF0TOKEN';
  assert.ok(htmlOf(prepareMarkdown(literal + ' $q$')).includes(literal));
});

test('operating checklist preserves checkboxes, quotes, symbols, ranges, code and math', () => {
  const source = [
    '# 核对清单', '> **说明：**仅供讨论，保留【待填】。', '',
    '## 1~5 和 8~10', '- [x] **阶段一** → **阶段二**，≤ 10% & ≥ 5%', '- [ ] 保留 ~~原值~~',
    '', '## 复核', '- [ ] **数量：**按 `a ** b` 计，金额为 $x_i$。', '- [x] 第二组',
    '', '1. ```text', '   $$ ** 文字 **', '   ```', '', '代码示例', '', '    ** 代码 ** $$',
  ].join('\n');
  const prepared = prepareMarkdown(source, { toc: 'on' });
  const html = htmlOf(prepared);
  assert.equal(html.match(/type="checkbox"/g).length, 4);
  assert.equal(html.match(/<del>/g).length, 1);
  assert.equal(html.match(/1~5 和 8~10/g).length, 2);
  assert.match(html, /<strong>阶段一<\/strong> → <strong>阶段二<\/strong>，≤ 10% &amp; ≥ 5%/);
  assert.match(html, /<blockquote>\s*<p><strong>说明：<\/strong>仅供讨论，保留【待填】。/);
  assert.match(html, /<code>a \*\* b<\/code>/);
  assert.match(html, /<code>\*\* 代码 \*\* \$\$/);
  assert.equal(prepared.stats.inlineMathCount, 1);
  assert.equal(prepared.stats.fencedBlockCount, 1);
  assert.doesNotMatch(html, /MD2PDF(?:KEEP|MATH)/);
});

test('preserve link destinations, HTML attributes and ambiguous numeric operators', () => {
  const source = '[链接](https://example.test/1~5?q=$x$) https://example.test/8~10\n\n' +
    '<a href="/1~3?q=$n$">文件</a>\n\n2 ** 3 + 4 ** 5';
  const prepared = prepareMarkdown(source);
  assert.equal(prepared.markdown, source);
  assert.equal(prepared.mathReplacements.length, 0);
  assert.deepEqual(prepared.stats.remainingStrongSpacing, [5]);
});
