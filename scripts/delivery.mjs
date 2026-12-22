import { createHash } from 'node:crypto';
import {
  constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, basename, isAbsolute, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = name => fileURLToPath(new URL(name, import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hash = path => digest(readFileSync(path));
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const locked = error => ['EPERM', 'EBUSY', 'EACCES'].includes(error.code);

export function sourceSnapshot(path, bytes = readFileSync(path)) {
  const stat = statSync(path);
  return { path, hash: digest(bytes), size: stat.size, mtimeMs: stat.mtimeMs };
}

function targetSnapshot(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('输出路径不是普通文件：' + path);
  try { return hash(path); }
  catch (error) {
    // An unreadable target is never replaced, even if it becomes writable later.
    if (locked(error)) return 'locked';
    throw error;
  }
}

function assertSource(before, resources) {
  const after = sourceSnapshot(before.path);
  if (before.hash !== after.hash || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error('源 Markdown 已变化，请按最新版重新转换。原 PDF 未替换。');
  }
  for (const item of resources) {
    if (!isAbsolute(item.path) || !isDigest(item.hash) ||
        !statSync(item.path, { throwIfNoEntry: false })?.isFile() || hash(item.path) !== item.hash) {
      throw new Error('本地图片或资源已变化，请重新转换：' + item.path);
    }
  }
}

export function pythonFor(options) {
  const required = ['pypdf'];
  if (options.qa !== 'off') required.push('PIL');
  if (options.watermark || options.ownerPasswordEnv) required.push('reportlab');
  if (options.ownerPasswordEnv) required.push('cryptography');
  const bundled = process.env.USERPROFILE && join(process.env.USERPROFILE,
    '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'python', 'python.exe');
  const candidates = [process.env.MD2PDF_PYTHON, bundled, 'python3', 'python'].filter(Boolean);
  for (const candidate of new Set(candidates)) {
    const check = spawnSync(candidate, ['-B', '-c', 'import ' + required.join(', ')],
      { windowsHide: true, timeout: 12000, encoding: 'utf8' });
    if (check.status === 0) return candidate;
  }
  throw new Error('未找到可用 Python，需安装 ' + required.join('、') + '，或指定 MD2PDF_PYTHON。');
}

function runPython(python, args) {
  const result = spawnSync(python, ['-B', ...args], {
    encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    windowsHide: true, maxBuffer: 12 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !result.stdout.trim()) throw new Error(result.stderr.trim() || 'Python 运行失败');
  return result;
}

function postprocess(python, inputPath, outputPath, options) {
  const args = [script('postprocess_pdf.py'), inputPath, outputPath];
  if (options.watermark) args.push('--watermark', options.watermark);
  args.push('--opacity', String(options.watermarkOpacity), '--angle', String(options.watermarkAngle));
  if (options.ownerPasswordEnv) args.push('--owner-password-env', options.ownerPasswordEnv);
  const result = runPython(python, args);
  if (result.status !== 0) throw new Error('PDF 后处理失败');
}

function checkPdf(python, candidate, dir, manifest, review, generated) {
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest), { flag: 'wx' });
  generated.push('manifest.json');
  const args = [script('qa_pdf.py'), candidate, '--manifest', manifestPath, '--out-dir', dir,
    '--render', review ? 'review' : 'none', '--strict'];
  if (review) args.push('--dpi', '132');
  if (manifest.tocLinkCount > 0) args.push('--expect-internal-links');
  const check = runPython(python, args);
  const report = JSON.parse(check.stdout);
  generated.push('qa-report.json');
  if (report.contact_sheet) generated.push('contact-sheet.png');
  for (const n of report.rendered_pages) generated.push('page-' + String(n).padStart(3, '0') + '.png');
  if (check.status !== 0) {
    throw new Error('未通过 PDF 检查，原 PDF 未替换。' + (report.failures?.join('；') || check.stdout));
  }
  return report;
}

// Hard-link a fully written local candidate without replacing a competing file.
function publishNew(candidate, output) {
  try { linkSync(candidate, output); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('文件已存在，未替换：' + output);
    if (!['ENOSYS', 'ENOTSUP', 'EXDEV', 'EPERM'].includes(error.code)) throw error;
    copyFileSync(candidate, output, constants.COPYFILE_EXCL);
  }
  return output;
}

function assertCandidate(path, pdfHash) {
  const stat = lstatSync(path);
  if (!isDigest(pdfHash) || !stat.isFile() || !stat.size || hash(path) !== pdfHash) {
    throw new Error('候选 PDF 为空、校验值缺失或内容已变化，请重新检查');
  }
}

// Serialize final checks between converters. Never remove a pre-existing lock.
export function publish(candidate, output, { source, resources, target, pdfHash }) {
  assertCandidate(candidate, pdfHash);
  assertSource(source, resources);
  const lock = output + '.md2pdf-lock';
  try { mkdirSync(lock); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('目标正在交付，请稍后重试：' + output);
    throw error;
  }
  try {
    const current = targetSnapshot(output);
    if (current !== target) throw new Error('目标 PDF 已变化，请重新检查，原文件未替换');
    if (target === null) return publishNew(candidate, output);
    if (target !== 'locked') {
      try { renameSync(candidate, output); return output; }
      catch (error) { if (!locked(error)) throw error; }
    }
    const fallback = output.replace(/\.pdf$/i, '_new.pdf');
    publishNew(candidate, fallback);
    console.warn('目标无法替换，已另存至 ' + fallback);
    return fallback;
  } finally {
    try { rmdirSync(lock); } catch { console.warn('交付锁未清理：' + lock); }
  }
}

// A review directory can acquire user files. Delete only our own unchanged artifacts.
function cleanup(dir, generated) {
  for (const [name, expected] of Object.entries(generated)) {
    if (!/^(candidate\.pdf|reviewed\.pdf|raw\.pdf|manifest\.json|review\.json|qa-report\.json|contact-sheet\.png|page-\d+\.png)$/.test(name)) continue;
    const file = join(dir, name);
    try {
      if (lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
          (expected === null || hash(file) === expected)) unlinkSync(file);
    } catch { console.warn('临时文件未清理：' + file); }
  }
  try { rmdirSync(dir); }
  catch { console.warn('保留未清理的文件：' + dir); }
}

function reviewed(dir, source, output) {
  if (!/^review-[A-Za-z0-9_-]{6}$/.test(basename(dir)) || !lstatSync(dir).isDirectory()) {
    throw new Error('请选择本次生成的 review- 目录');
  }
  const receiptBytes = readFileSync(join(dir, 'review.json'));
  const receipt = JSON.parse(receiptBytes);
  if (source.path !== receipt.source?.path || source.hash !== receipt.source.hash ||
      output !== receipt.output) throw new Error('原稿或输出位置与送审时不一致');
  if (!isDigest(receipt.pdfHash) || !Object.hasOwn(receipt, 'target') ||
      !Array.isArray(receipt.resources) || receipt.generated?.['candidate.pdf'] !== receipt.pdfHash ||
      !Object.values(receipt.generated).every(isDigest)) {
    throw new Error('预览回执缺少有效校验值，请重新预览');
  }
  mkdirSync(dirname(output), { recursive: true });
  const stage = mkdtempSync(join(dirname(output), '.md2pdf-'));
  let finalPath;
  try {
    const local = join(stage, 'reviewed.pdf');
    copyFileSync(join(dir, 'candidate.pdf'), local, constants.COPYFILE_EXCL);
    finalPath = publish(local, output, receipt);
  } finally { cleanup(stage, { 'reviewed.pdf': null }); }
  console.log('已交付 ' + finalPath);
  cleanup(dir, { ...receipt.generated, 'review.json': digest(receiptBytes) });
}

export async function deliver(source, output, options, render) {
  if (options.publishReviewed) return reviewed(resolve(options.publishReviewed), source, output);
  const post = options.watermark || options.ownerPasswordEnv;
  if (options.ownerPasswordEnv && !process.env[options.ownerPasswordEnv]) {
    throw new Error('未设置指定的所有者密码环境变量');
  }
  const target = targetSnapshot(output);
  if (options.qa === 'off' && target !== null) throw new Error('跳过质检仅支持另存预览，不能覆盖现有文件');
  const python = post || options.qa !== 'off' ? pythonFor(options) : null;
  const parent = options.reviewDir ? resolve(options.reviewDir) : dirname(output);
  mkdirSync(parent, { recursive: true });
  const temp = mkdtempSync(join(parent, options.reviewDir ? 'review-' : '.md2pdf-'));
  const generated = [post ? 'raw.pdf' : 'candidate.pdf'];
  let staged = false;
  try {
    const candidate = join(temp, 'candidate.pdf');
    const raw = post ? join(temp, 'raw.pdf') : candidate;
    const { manifest, warnings, profile, resources = [] } = await render(raw);
    if (post) {
      generated.push('candidate.pdf');
      postprocess(python, raw, candidate, options);
      unlinkSync(raw);
      generated.shift();
    }
    const receipt = { source, output, resources, target, pdfHash: hash(candidate) };
    const report = options.qa !== 'off'
      ? checkPdf(python, candidate, temp, manifest, !!options.reviewDir, generated) : null;
    for (const issue of new Set([...warnings, ...(report?.warnings || [])])) console.warn('提示：' + issue);
    console.log('版式 ' + profile + ' · ' + (report ? report.pages + ' 页 · 自动检查通过' : '未执行 PDF 检查'));
    if (options.reviewDir) {
      assertSource(source, resources);
      assertCandidate(candidate, receipt.pdfHash);
      receipt.generated = Object.fromEntries(generated.map(name =>
        [name, name === 'candidate.pdf' ? receipt.pdfHash : hash(join(temp, name))]));
      writeFileSync(join(temp, 'review.json'), JSON.stringify(receipt), { flag: 'wx' });
      staged = true;
      console.log('预览目录：' + temp);
      return;
    }
    const finalPath = publish(candidate, output, receipt);
    console.log('已生成 ' + finalPath);
  } finally {
    if (!staged) cleanup(temp, Object.fromEntries(generated.map(name => [name, null])));
  }
}
