#!/usr/bin/env node
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { pythonFor } from './delivery.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));
const fixture = name => join(project, 'tests', 'fixtures', name + '.md');
const dir = mkdtempSync(join(tmpdir(), 'md2pdf-smoke-'));
const output = join(dir, 'smoke.pdf');
function convert(input, args, expectedError = null) {
  const result = spawnSync(process.execPath, [join(project, 'convert.mjs'), input, output, ...args],
    { cwd: project, encoding: 'utf8', timeout: 180000, windowsHide: true,
      env: { ...process.env, MD2PDF_TEST_OWNER: randomUUID() } });
  if (result.error) throw result.error;
  if (expectedError) {
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expectedError);
  } else assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}
function checkPdf() {
  const pdf = readFileSync(output);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  return pdf;
}
try {
  const python = pythonFor({ qa: 'strict', watermark: 'TEST' });
  const tests = spawnSync(python, ['-B', 'scripts/test_qa_pdf.py'], { cwd: project, stdio: 'inherit' });
  assert.equal(tests.status, 0);
  const source = fixture('toc-highlight');
  writeFileSync(output, 'previous');
  convert(source, ['--review-dir='], /参数不能为空/);
  convert(source, ['--publish-reviewed='], /参数不能为空/);
  assert.equal(readFileSync(output, 'utf8'), 'previous');
  convert(source, ['--toc', 'on', '--watermark', 'TEST', '--owner-password-env', 'MD2PDF_TEST_OWNER',
    '--review-dir', dir]);
  const review = join(dir, readdirSync(dir).find(s => s.startsWith('review-')));
  const qa = JSON.parse(readFileSync(join(review, 'qa-report.json')));
  assert.ok(qa.encrypted && qa.link_annotations.internal >= 5);
  assert.equal(qa.link_annotations.broken_internal_pages.length, 0);
  assert.equal(qa.contact_pages.length, qa.pages);
  assert.equal(readFileSync(output, 'utf8'), 'previous');
  const approved = readFileSync(join(review, 'candidate.pdf'));
  convert(source, ['--publish-reviewed', review]);
  assert.deepEqual(checkPdf(), approved);
  assert.ok(!existsSync(review));
  convert(fixture('regression'), ['--toc', 'on', '--orientation', 'portrait']);
  const valid = checkPdf();
  convert(fixture('invalid-fence'), [], /代码围栏未闭合/);
  assert.deepEqual(checkPdf(), valid);
  const missing = join(dir, 'missing.md');
  writeFileSync(missing, '# Title\n\n![not found](none.png)');
  convert(missing, [], /图片加载失败/);
  assert.deepEqual(checkPdf(), valid);
  const log = convert(fixture('no-heading'), ['--verbose']);
  const stats = JSON.parse(log.split('\n').find(l => l.startsWith('{')));
  assert.equal(stats.mermaidCount, 0);
  assert.ok(stats.htmlBytes < 100000);
  console.log('md2pdf smoke test passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
