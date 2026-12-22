// All page geometry is in millimetres. Browser measurements use CSS pixels.
const profiles = {
  business: { top: 13, right: 14, bottom: 16, left: 14 },
  technical: { top: 15, right: 15, bottom: 17, left: 15 },
  simple: { top: 17, right: 18, bottom: 18, left: 18 },
};

export function selectProfile(markdown, stats = {}, requested = 'auto') {
  if (requested !== 'auto') {
    if (!Object.hasOwn(profiles, requested)) throw new Error(`不支持的排版类型：${requested}`);
    return requested;
  }
  if (stats.fencedBlockCount || stats.mermaidCount || stats.displayMathCount || stats.inlineMathCount || stats.codeBlockCount) {
    return 'technical';
  }
  return stats.tableCount || /^\s*\|?\s*:?-{2,}:?\s*\|\s*:?-{2,}/m.test(markdown)
    || /^#\s+.*(?:方案|报告|对比|分析|简报|复盘|预算)/m.test(markdown)
    ? 'business' : 'simple';
}

export function pageSettings(profile) {
  return { ...profiles[profile] };
}

export function layoutCss(profile) {
  const { top, right, bottom, left } = pageSettings(profile);
  const business = profile === 'business';
  const technical = profile === 'technical';
  return `
    @page { size: A4; margin: ${top}mm ${right}mm ${bottom}mm ${left}mm; }
    @page md2pdf-landscape { size: A4 landscape; margin: ${top}mm ${right}mm ${bottom}mm ${left}mm; }
    body { font-size: ${business ? '10.8pt' : '11pt'}; line-height: ${business ? 1.62 : technical ? 1.65 : 1.78};
      color: #172d40; line-break: strict; overflow-wrap: anywhere; }
    h1, h2, h3, h4, h5, h6 {
      line-height: 1.38; break-inside: avoid; break-after: avoid-page; text-wrap: balance;
    }
    h1 { margin: 0 0 10px; font-size: 19pt; padding-bottom: 6px; }
    h2 { margin: 14px 0 7px; font-size: 14pt; padding-bottom: 3px; border-bottom: 1px solid #adc7d7; }
    h3 { margin: 12px 0 6px; font-size: 12pt; }
    h4 { margin: 10px 0 4px; font-size: 11pt; }
    p { text-align: start; orphans: 2; widows: 2; }
    blockquote { font-style: normal; }
    table { font-size: ${business ? '10.4pt' : '10pt'}; line-height: 1.48; margin: 8px 0; }
    th, td { overflow-wrap: anywhere; padding: 5px 8px; font-variant-numeric: tabular-nums; }
    th { color: #fff; background: #16466a; border-color: #3a607c; vertical-align: middle; }
    thead { break-inside: avoid; }
    .md2-wide th, .md2-wide td { padding: 4px; }
    .md2-wide { font-size: 9.5pt; }
    .md2-short { white-space: nowrap; }
    .md2-numeric { white-space: nowrap; text-align: end; }
    .md2-split-row { break-inside: auto; page-break-inside: auto; }
    .md2-chapter { break-before: page; margin-top: 0; }
    .md2-picture { margin: 8px 0; break-inside: avoid; line-height: 0; text-align: center; }
    .md2-picture img { max-height: ${297 - top - bottom - 4}mm; object-fit: contain; }
    .md2-picture img:not([width]):not([height]) { width: 100%; }
    .math-block .katex-display { min-width: 0; }
    .mermaid-full-page { min-height: ${297 - top - bottom - 3}mm; }
    .mermaid-landscape { min-height: ${210 - top - bottom - 3}mm; }
    .mermaid-full-page svg { max-height: ${297 - top - bottom - 12}mm !important; }
    .mermaid-landscape svg { max-height: ${210 - top - bottom - 10}mm !important; }
    .md2-figure-title { break-before: page; margin-top: 0; }
    .md2-figure-title + .mermaid-full-page { break-before: auto; min-height: var(--md2-figure-height); }
    .md2-figure-title + .mermaid-full-page svg { max-height: var(--md2-figure-height) !important; }
    .mermaid .nodeLabel, .mermaid .edgeLabel { line-break: auto; overflow-wrap: normal; }
    .mermaid .nodeLabel p, .mermaid .edgeLabel p { text-align: center; text-wrap: balance; }
    ${business ? `
      h1 { color: #123a5a; border-color: #12816d; }
      h3, p strong, li strong { color: #075c51; }
      th, td { padding: 7px 8px; line-height: 1.56; }
      td { text-wrap: pretty; }
      th.md2-proposed { background: #086557; border-color: #207569; }
      td.md2-proposed { background: #f0f8f5; }
      .md2-spacious td, .md2-spacious th { padding: 11px 10px; font-size: 10.8pt; line-height: 1.69; }
    ` : technical ? `
      body { font-size: 10.6pt; line-height: 1.54; }
      h3 { margin: 10px 0 5px; font-size: 11.5pt; }
      blockquote { margin: 8px 0; padding: 6px 12px; }
      pre { font-size: 9.5pt; line-height: 1.5; }
      code { font-variant-ligatures: none; }
      :not(pre) > code { overflow-wrap: anywhere; }
    ` : `
      h1, h2 { border: none; padding-bottom: 0; }
      h2 { margin-top: 20px; }
      p { margin: 9px 0; }
    `}
  `;
}

// Serialized by Puppeteer. Do not capture module variables here.
export async function layoutPage({ profile, width, height, diagram = 'auto', orientation = 'auto', chapterPages = false }) {
  const warnings = [];
  const errors = [];
  const wholeTables = [];
  const mm = 96 / 25.4;
  const all = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const headings = 'h1,h2,h3,h4,h5,h6';
  const text = (node) => node.textContent.trim();
  const tables = all('table');
  const autoWidth = new Set();
  const images = Array.from(document.images);
  const diagrams = all('.mermaid');
  const bodyWidth = Math.min(document.body.clientWidth, width);

  if (chapterPages) {
    for (const section of all('body > h2')) {
      if (section.previousElementSibling) section.classList.add('md2-chapter');
    }
  }
  for (const p of all('p')) {
    if (p.closest('.mermaid, .katex')) continue;
    if (p.childElementCount === 1 && p.firstElementChild.matches('img, a:has(> img:only-child)') && !text(p)) {
      p.classList.add('md2-picture');
    } else if (p.nextElementSibling && text(p).length <= 40 && /[：:]$/.test(text(p))) {
      p.classList.add('keep-with-next');
    }
  }

  for (const table of tables) {
    const header = table.tHead?.rows[0];
    if (!header) continue;
    const columns = header.cells.length;
    if (columns >= 6) table.classList.add('md2-wide');
    // Leave merged cells and explicit column widths to the author.
    if (table.querySelector('colgroup, [colspan], [rowspan], [width], [style*="width"]')) continue;
    autoWidth.add(table);
    const rows = Array.from(table.tBodies[0]?.rows || []);
    const labels = Array.from(header.cells, text);
    const original = /原方案|旧方案|现行方案|老方案/;
    const contrast = labels.some((label) => original.test(label));
    for (const [index, cell] of Array.from(header.cells).entries()) {
      const values = rows.map((row) => row.cells[index]).filter(Boolean);
      // Keep short headings intact when a column has room for four CJK characters.
      if (columns <= 7 && /^[\u3400-\u9fff]{2,5}$/.test(labels[index])) cell.classList.add('md2-short');
      if (profile === 'business' && contrast && /方案/.test(labels[index]) && !original.test(labels[index])) {
        for (const item of [cell, ...values]) item.classList.add('md2-proposed');
      }
      if (values.length > 0 && values.every((item) => /^(?:[+−-]?[¥￥$]?[\d,.]+(?:%|万|亿|元|天|台)?|[—-])$/.test(text(item))
        && text(item).length <= 12) && columns <= 5) {
        for (const item of [cell, ...values]) {
          if (!item.hasAttribute('align') && !item.style.textAlign) item.classList.add('md2-numeric');
        }
      }
    }
    if (profile === 'business' && columns >= 2 && columns <= 4 && rows.length) {
      const longest = Math.max(labels[0].length, ...rows.map((row) => text(row.cells[0] || row).length));
      if (longest <= 7) header.cells[0].style.width = `${Math.max(4, longest) + 1.6}em`;
      else if (columns === 2) header.cells[0].style.width = '32%';
      else header.cells[0].style.width = '21%';
      if (columns === 3 && contrast) header.cells[1].style.width = '43%';
    }
  }

  function graphSignature(svg) {
    const labels = all('.nodeLabel, .edgeLabel, .cluster-label', svg)
      .map((node) => text(node).replace(/\s/g, '')).sort();
    const edges = all('path.flowchart-link', svg).map((edge) => edge.id.replace(/^.*?-L_/, 'L_')).sort();
    return JSON.stringify([all('.node', svg).length, edges, labels]);
  }

  function overlapsTitle(svg) {
    const nodes = all('.node', svg).map((item) => item.getBoundingClientRect());
    return all('.cluster-label', svg).some((label) => {
      const a = label.getBoundingClientRect();
      return nodes.some((b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom);
    });
  }

  // Move a group caption inside its own header strip if a connector runs through it.
  function clearConnectors(svg) {
    const labels = all('g.cluster > g.cluster-label', svg);
    const edges = all('path.flowchart-link', svg);
    if (!labels.length || !edges.length || edges.length > 100) return;
    const points = [];
    for (const path of edges) {
      const matrix = path.getScreenCTM();
      const length = path.getTotalLength();
      const intervals = Math.min(320, Math.ceil(length * matrix.a / 3));
      for (let step = 0; step < intervals; step++) {
        points.push(path.getPointAtLength(length * step / intervals).matrixTransform(matrix));
      }
    }
    for (const label of labels) {
      const frame = label.parentElement.querySelector(':scope > rect')?.getBoundingClientRect();
      const box = label.getBoundingClientRect();
      const scale = label.parentElement.getScreenCTM().a;
      if (!frame || !box.width || scale <= 0) continue;
      const xs = points.filter(({ y }) => y >= box.top - 2 && y <= box.bottom + 2).map(({ x }) => x);
      const free = (x) => x >= frame.left + 4 && x + box.width <= frame.right - 4 &&
        !xs.some((p) => p >= x - 5 && p <= x + box.width + 5);
      if (free(box.left)) continue;
      const target = xs.flatMap((x) => [x + 6, x - box.width - 6]).filter(free)
        .sort((a, b) => Math.abs(a - box.left) - Math.abs(b - box.left))[0];
      if (target != null) {
        const dx = (target - box.left) / scale;
        label.setAttribute('transform', `translate(${dx},0) ${label.getAttribute('transform') || ''}`);
      }
    }
  }

  function graphSize(svg, reserved) {
    const view = svg.viewBox?.baseVal;
    const w = view?.width || svg.clientWidth;
    const h = view?.height || svg.clientHeight;
    if (!w || !h) throw new Error('图表无有效尺寸');
    const portrait = Math.min(bodyWidth / w, (height - mm * 12 - reserved) / h);
    const horizontal = Math.min((bodyWidth + 87 * mm) / w, (height - 97 * mm - reserved) / h);
    const landscape = orientation !== 'portrait' && horizontal > portrait * 1.12;
    const sizes = all('text, foreignObject .nodeLabel, foreignObject .edgeLabel', svg)
      .filter((node) => text(node)).map((node) => parseFloat(getComputedStyle(node).fontSize)).filter(Boolean);
    const points = sizes.length ? Math.min(...sizes) * .75 : 0;
    return { w, h, landscape, points, pt: points * (landscape ? horizontal : portrait) };
  }

  for (const [i, block] of diagrams.entries()) {
    const svg = block.querySelector('svg');
    if (!svg) continue;
    const mode = ['normal', 'full-page'].includes(block.dataset.layout) ? block.dataset.layout : diagram;
    const title = block.previousElementSibling;
    const withTitle = title?.matches(headings);
    const reserved = withTitle ? title.offsetHeight + parseFloat(getComputedStyle(title).marginBottom) + 4 : 0;
    let size = graphSize(svg, reserved);
    const count = block.querySelectorAll('.node, .actor, .stateGroup, .cluster').length;
    let full = mode === 'full-page' || (mode === 'auto' &&
      (count >= 14 || size.w >= 900 || size.h >= 600 || size.h * bodyWidth / size.w > height * 0.68));

    // Retry only dense flowcharts. Keep the original SVG until all topology and label checks pass.
    if (full && size.pt && size.pt < 8 && /^\s*(?:flowchart|graph)\s/i.test(block.__md2Source || '')) {
      const config = mermaid.mermaidAPI.getConfig();
      const alternate = document.createElement('div');
      alternate.className = 'mermaid';
      document.body.append(alternate);
      try {
        mermaid.initialize({
          ...config,
          themeVariables: { ...config.themeVariables, fontSize: '20px' },
          flowchart: { ...config.flowchart, nodeSpacing: 20, rankSpacing: 22, padding: 6,
            wrappingWidth: 260, subGraphTitleMargin: { top: 2, bottom: 22 } },
        });
        const result = await mermaid.render('md2compact' + i, block.__md2Source);
        alternate.innerHTML = result.svg;
        const candidate = alternate.querySelector('svg');
        const candidateSize = graphSize(candidate, reserved);
        if (candidateSize.pt > size.pt && graphSignature(svg) === graphSignature(candidate) && !overlapsTitle(candidate)) {
          svg.replaceWith(candidate);
          size = candidateSize;
        }
      } catch {
        warnings.push(`图表 ${i + 1} 紧凑排版不可用，保留首次渲染`);
      } finally {
        alternate.remove();
        mermaid.initialize(config);
      }
    }
    // Avoid isolating a short opening paragraph on an otherwise empty first page.
    let available = 190 * mm;
    const lead = block.offsetTop;
    if (full && mode === 'auto' && !size.landscape && lead < height * .32 && !chapterPages) {
      const room = height - lead - 25;
      if (size.points * Math.min(bodyWidth / size.w, room / size.h) >= 8) {
        full = false;
        available = room;
        block.querySelector('svg').style.setProperty('max-height', room + 'px', 'important');
      }
    }
    const landscape = full && size.landscape;
    block.classList.toggle('mermaid-full-page', full);
    block.classList.toggle('mermaid-landscape', landscape);
    if (full && withTitle) {
      title.classList.add('md2-figure-title');
      if (landscape) title.style.page = 'md2pdf-landscape';
      block.style.setProperty('--md2-figure-height', `${height - (landscape ? 97 : 12) * mm - reserved}px`);
    }
    const smallest = full ? size.pt : size.points * Math.min(bodyWidth / size.w, available / size.h);
    const finalSvg = block.querySelector('svg');
    if (finalSvg !== svg) clearConnectors(finalSvg);
    if (overlapsTitle(finalSvg)) warnings.push(`图表 ${i + 1} 分组标题可能与节点重叠`);
    if (smallest && smallest < 8) {
      warnings.push(`图表 ${i + 1} 最小字号约 ${smallest.toFixed(1)} pt，建议检查分支布局与标签可读性`);
    }
  }

  // Fit the real KaTeX glyph container, not its block-level wrapper.
  const math = all('.math-block, .math-inline');
  function mathWidth(box) {
    const glyphs = box.querySelector('.katex-html');
    if (!glyphs) return 0;
    const rect = glyphs.getBoundingClientRect();
    return Math.max(rect.width, glyphs.scrollWidth);
  }
  math.forEach((box, i) => {
    const available = Math.min(bodyWidth, box.parentElement.clientWidth || bodyWidth, box.clientWidth || bodyWidth);
    const measured = mathWidth(box);
    if (measured <= available + 1) return;
    const before = parseFloat(getComputedStyle(box).fontSize);
    const after = before * (available - 2) / measured;
    box.style.fontSize = `${after}px`;
    if (after * .75 < 8) warnings.push(`公式 ${i + 1} 适配页宽后小于 8 pt，建议分行`);
    if (mathWidth(box) > available + 2) errors.push(`公式 ${i + 1} 超出可印宽度`);
  });

  images.forEach((image, i) => {
    if (!image.naturalWidth || image.closest('.mermaid') || /\.svg(?:[?#]|$)|^data:image\/svg/i.test(image.currentSrc)) return;
    const rect = image.getBoundingClientRect();
    const dpi = 96 * Math.min(image.naturalWidth / rect.width, image.naturalHeight / rect.height);
    if (dpi < 140) warnings.push(`图片 ${i + 1} 有效分辨率约 ${Math.round(dpi)} dpi，建议检查小字清晰度`);
    if (rect.left < -2 || rect.right > width + 2 || rect.width > bodyWidth + 2 || rect.height > height + 2) errors.push(`图片 ${i + 1} 超出可打印区域`);
  });

  tables.forEach((table, i) => {
    if (table.scrollWidth > bodyWidth + 2) {
      for (const item of all('.md2-numeric,.md2-short', table)) item.classList.remove('md2-numeric', 'md2-short');
      table.classList.add('md2-wide');
      if (table.scrollWidth > bodyWidth + 2) warnings.push(`表格 ${i + 1} 可能超出页宽，请检查长字段`);
    }
    const h = table.getBoundingClientRect().height;
    const next = table.nextElementSibling;
    // Expand a stand-alone closing section only when its original table cannot fit the current page.
    const heading = table.previousElementSibling;
    const tail = next?.matches('p') ? next : table;
    if (profile === 'business' && i === tables.length - 1 && heading?.matches('h2') &&
        (!tail.nextElementSibling || tail.nextElementSibling.matches('script')) &&
        h > height * .38 && h < height * .60 && table.tHead?.rows[0]?.cells.length === 3 &&
        autoWidth.has(table) &&
        (heading.offsetTop % height) + h > height) {
      const first = table.tHead.rows[0].cells[0];
      const originalWidth = first.style.width;
      first.style.width = '20%';
      table.classList.add('md2-spacious');
      if (table.offsetHeight > height * .72 || tail.offsetTop + tail.offsetHeight - heading.offsetTop > height * .88 ||
          table.scrollWidth > bodyWidth + 2) {
        first.style.width = originalWidth;
        table.classList.remove('md2-spacious');
      }
    }
    if (h <= height * 0.72 && !table.style.breakInside && !table.closest('td')) {
      table.classList.add('keep-together');
      wholeTables.push(i);
      if (next?.matches('p') && next.firstElementChild?.matches('strong') && text(next).length < 50) {
        table.classList.add('keep-with-next');
      }
    } else if (h > height) {
      const limit = height - (table.tHead?.offsetHeight || 0) - 8;
      for (const row of table.rows) {
        if (row.offsetHeight > limit) row.classList.add('md2-split-row');
      }
    }
  });
  for (const block of all('pre,blockquote')) {
    if (block.offsetHeight < height * 0.48 && !block.style.breakInside) block.classList.add('keep-together');
  }
  for (const title of all(headings)) {
    if (title.closest('.mermaid') || title.style.breakAfter) continue;
    const next = title.nextElementSibling;
    if (!next || next.matches('.md2-chapter, .mermaid-full-page')) continue;
    title.classList.add('keep-with-next');
    if (next.matches('p') && next.offsetHeight < height * .15) {
      next.classList.add('keep-together');
      const subject = next.nextElementSibling;
      if (subject?.matches('table.keep-together, .md2-picture') &&
          title.offsetHeight + next.offsetHeight + subject.offsetHeight < height * .75) {
        next.classList.add('keep-with-next');
      }
    }
  }
  return { warnings, errors, wholeTables };
}
