import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deliver, publish, sourceSnapshot } from './delivery.mjs';
import { selectProfile, pageSettings } from './layout.mjs';

function testFiles(t) {
  const root = mkdtempSync(join(tmpdir(), 'md2pdf-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const md = join(root, 'memo.md');
  const pdf = join(root, 'memo.pdf');
  const file = join(root, 'candidate.pdf');
  writeFileSync(md, '原稿');
  writeFileSync(pdf, 'last good');
  writeFileSync(file, 'replacement');
  const receipt = {
    source: sourceSnapshot(md, Buffer.from('原稿')), resources: [], output: pdf,
    target: sourceSnapshot(pdf).hash, pdfHash: sourceSnapshot(file).hash,
  };
  return { root, md, pdf, file, receipt };
}

test('same-length source edit and changed candidate leave the last PDF intact', t => {
  const { file, pdf, md, receipt } = testFiles(t);
  assert.deepEqual(receipt.source, sourceSnapshot(md));
  assert.throws(() => publish(file, pdf, { ...receipt, pdfHash: 'f'.repeat(64) }), /候选/);
  writeFileSync(md, '改稿');
  assert.throws(() => publish(file, pdf, receipt), /源 Markdown/);
  assert.equal(readFileSync(pdf, 'utf8'), 'last good');
});

test('checked replacement is atomic; competing publishers cannot consume another lock', t => {
  const { file, pdf, receipt } = testFiles(t);
  const lock = pdf + '.md2pdf-lock';
  mkdirSync(lock);
  assert.throws(() => publish(file, pdf, receipt), /正在交付/);
  assert.ok(existsSync(lock));
  assert.equal(readFileSync(pdf, 'utf8'), 'last good');
  rmdirSync(lock);
  publish(file, pdf, receipt);
  assert.equal(readFileSync(pdf, 'utf8'), 'replacement');
  assert.ok(!existsSync(lock));
});

test('unchecked previews never overwrite an existing or newly created PDF', async t => {
  const { root, pdf, receipt } = testFiles(t);
  await assert.rejects(deliver(receipt.source, pdf, { qa: 'off' }), /不能覆盖/);
  const output = join(root, 'new.pdf');
  await assert.rejects(deliver(receipt.source, output, { qa: 'off' }, async raw => {
    writeFileSync(raw, 'draft');
    writeFileSync(output, 'newer');
    return { warnings: [], profile: 'simple' };
  }), /目标 PDF 已变化/);
  assert.equal(readFileSync(output, 'utf8'), 'newer');
});

test('review binds target, candidate, resources and cleanup inventory', async t => {
  const { root, pdf, file, receipt } = testFiles(t);
  const image = join(root, 'chart.png');
  writeFileSync(image, 'first');
  receipt.resources = [{ path: image, hash: sourceSnapshot(image).hash }];
  const dir = mkdtempSync(join(root, 'review-'));
  const page = join(dir, 'page-001.png');
  const extra = join(dir, 'page-999.png');
  writeFileSync(page, 'generated');
  writeFileSync(extra, 'user file');
  writeFileSync(join(dir, 'candidate.pdf'), readFileSync(file));
  receipt.generated = { 'candidate.pdf': receipt.pdfHash, 'page-001.png': sourceSnapshot(page).hash };
  const confirm = hash => {
    writeFileSync(join(dir, 'review.json'), JSON.stringify({ ...receipt, pdfHash: hash }));
    return deliver(receipt.source, pdf, { publishReviewed: dir });
  };
  await assert.rejects(confirm(undefined), /校验值/);
  await assert.rejects(confirm(''), /校验值/);
  writeFileSync(image, 'other');
  await assert.rejects(confirm(receipt.pdfHash), /本地图片/);
  assert.equal(readFileSync(pdf, 'utf8'), 'last good');
  writeFileSync(image, 'first');
  writeFileSync(pdf, 'more recent');
  await assert.rejects(confirm(receipt.pdfHash), /目标 PDF 已变化/);
  assert.equal(readFileSync(pdf, 'utf8'), 'more recent');
  writeFileSync(pdf, 'last good');
  writeFileSync(page, 'user edit');
  await confirm(receipt.pdfHash);
  assert.equal(readFileSync(pdf, 'utf8'), 'replacement');
  assert.deepEqual(readdirSync(dir).sort(), ['page-001.png', 'page-999.png']);
  assert.equal(readFileSync(page, 'utf8'), 'user edit');
});

test('failed render only cleans files assigned to this conversion', async t => {
  const { root, receipt } = testFiles(t);
  let extra;
  await assert.rejects(deliver(receipt.source, join(root, 'new.pdf'), { qa: 'off' }, async raw => {
    extra = join(dirname(raw), 'page-001.png');
    writeFileSync(extra, 'not ours');
    writeFileSync(raw, 'draft');
    throw new Error('synthetic failure');
  }), /synthetic failure/);
  assert.equal(readFileSync(extra, 'utf8'), 'not ours');
  assert.deepEqual(readdirSync(dirname(extra)), ['page-001.png']);
});

test('bad output fails at the PDF check, keeps previous PDF and removes staging files', async t => {
  const { root, pdf, receipt } = testFiles(t);
  const before = readdirSync(root);
  await assert.rejects(deliver(receipt.source, pdf, { qa: 'strict' }, async raw => {
    writeFileSync(raw, 'not a PDF');
    return { manifest: {}, warnings: [], profile: 'simple' };
  }), /qa error|未通过 PDF 检查/);
  assert.deepEqual(readdirSync(root), before);
  assert.equal(readFileSync(pdf, 'utf8'), 'last good');
});

test('auto profile follows the structure, with explicit override', () => {
  assert.equal(selectProfile('一般说明'), 'simple');
  assert.equal(selectProfile('标题\n|---|---|'), 'business');
  assert.equal(selectProfile('技术', { mermaidCount: 1 }), 'technical');
  assert.equal(selectProfile('技术', { mermaidCount: 1 }, 'business'), 'business');
  assert.throws(() => selectProfile('', {}, 'unknown'));
  assert.ok(pageSettings('business').left > 0);
});
