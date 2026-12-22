#!/usr/bin/env python3
"""Inspect a PDF and optionally compare it to its print-time content manifest."""

from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from itertools import groupby
import json
import math
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unicodedata
from urllib.parse import urlsplit, unquote

from PIL import Image, ImageDraw
from pypdf import PdfReader


RAW_PATTERNS = {
    "double_dollar": re.compile(r"\$\$"),
    "latex_frac": re.compile(r"\\frac\b"),
    "latex_times": re.compile(r"\\times\b"),
    "markdown_fence": re.compile(r"\x60{3}"),
    "double_asterisk": re.compile(r"\*\*"),
    "mermaid_error": re.compile(r"(?:syntax|parse) error", re.IGNORECASE),
}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("input_pdf", type=Path)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, help="UTF-8 content manifest from the converter")
    parser.add_argument("--render", choices=("all", "sample", "none", "review"), default="sample")
    parser.add_argument("--dpi", type=int, default=100, help="full resolution for selected pages")
    parser.add_argument("--strict", action="store_true")
    parser.add_argument("--expect-internal-links", action="store_true",
                        help="require valid internal destinations in the output PDF")
    args = parser.parse_args()
    if args.dpi <= 0:
        parser.error("--dpi must be positive")
    return args


def sample_pages(page_count: int) -> list[int]:
    if page_count <= 8:
        return list(range(1, page_count + 1))
    values = {1, page_count, 2, page_count - 1}
    values.update({round(1 + (page_count - 1) * fraction) for fraction in (0.25, 0.5, 0.75)})
    return sorted(values)


def locate_pdftoppm() -> str:
    command = shutil.which("pdftoppm")
    if command:
        return command
    candidate = (
        Path.home()
        / ".cache/codex-runtimes/codex-primary-runtime/dependencies/native/poppler/Library/bin/pdftoppm.exe"
    )
    if candidate.is_file():
        return str(candidate)
    raise FileNotFoundError("pdftoppm not found")


def render_pages(pdf: Path, output_dir: Path, pages: list[int], dpi: int) -> list[Path]:
    """One Poppler process per consecutive range. Never reuse stale page images."""
    if not pages:
        return []
    poppler = locate_pdftoppm()
    rendered = []
    with TemporaryDirectory(dir=output_dir) as tmp:
        for _, group in groupby(enumerate(sorted(set(pages))), lambda item: item[1] - item[0]):
            batch = [page for _, page in group]
            prefix = Path(tmp) / "scan"
            command = [poppler, "-png", "-r", str(dpi), "-f", str(batch[0]), "-l", str(batch[-1]),
                       str(pdf), str(prefix)]
            subprocess.run(command, capture_output=True, check=True, timeout=120 + 5 * len(batch))
            images = {int(p.stem.split("-")[-1]): p for p in Path(tmp).glob("scan-*.png")}
            for number in batch:
                if number not in images:
                    raise RuntimeError(f"missing rendered page {number}")
                rendered.append(images[number].replace(output_dir / f"page-{number:03d}.png"))
    return rendered


def make_contact_sheet(images: list[Path], output_path: Path) -> None:
    if not images:
        return
    columns = min(4, len(images))
    cell_w, cell_h = 280, 410
    sheet = Image.new("RGB", (columns * cell_w, math.ceil(len(images) / columns) * cell_h), "white")
    draw = ImageDraw.Draw(sheet)
    for index, path in enumerate(images):
        x, y = (index % columns) * cell_w, (index // columns) * cell_h
        with Image.open(path) as image:
            image.thumbnail((260, 368))
            sheet.paste(image, (x + (cell_w - image.width) // 2, y + 28))
        draw.text((x + 10, y + 6), path.stem, fill="black")
    sheet.save(output_path)


def canonical_uri(uri: str) -> tuple:
    # Split before decoding so escaped query separators are not treated as new parameters.
    parsed = urlsplit(uri.strip())
    path = parsed.path or ("/" if parsed.netloc else "")
    return (parsed.scheme.lower(), parsed.netloc.lower(), tuple(map(unquote, path.split("/"))),
            tuple(unquote(part) for part in parsed.query.split("&")), unquote(parsed.fragment))


def inspect_link_annotations(reader: PdfReader, expected_external=()) -> dict:
    named = reader.named_destinations
    page_ids = {page.indirect_reference.idnum for page in reader.pages}
    counts = Counter()
    pages, broken, urls, targets = set(), set(), set(), set()
    for number, page in enumerate(reader.pages, 1):
        for ref in page.get("/Annots") or []:
            link = ref.get_object()
            if link.get("/Subtype") != "/Link":
                continue
            pages.add(number)
            action = link["/A"] if "/A" in link else {}
            if "/Dest" in link or action.get("/S") == "/GoTo":
                counts["internal"] += 1
                dest = link["/Dest"] if "/Dest" in link else action.get("/D")
                if hasattr(dest, "get_object"):
                    dest = dest.get_object()
                anchor = dest if isinstance(dest, str) else None
                if anchor in named:
                    dest = named[anchor].dest_array
                if not (isinstance(dest, list) and len(dest) >= 2 and getattr(dest[0], "idnum", None) in page_ids):
                    broken.add(number)
                else:
                    targets.add(anchor or (dest[0].idnum, *map(str, dest[1:])))
            elif action.get("/S") == "/URI":
                counts["external"] += 1
                urls.add(canonical_uri(str(action.get("/URI", ""))))
            else:
                counts["other"] += 1
    expected = {canonical_uri(url) for url in expected_external}
    return {
        "total": sum(counts.values()), "internal": counts["internal"], "external": counts["external"],
        "other": counts["other"], "pages": sorted(pages), "named_destinations": len(named),
        "broken_internal_pages": sorted(broken), "distinct_internal": len(targets),
        "distinct_external": len(urls),
        "missing_external": len(expected - urls),
    }


def normalize(text: str) -> str:
    return re.sub(r"[\u00ad\u200b\ufeff]", "", unicodedata.normalize("NFKC", text)).replace("−", "-")


def compact(text: str) -> str:
    return "".join(normalize(text).split())


IMPORTANT = re.compile(r"【[^【】]*】|[+-]?[¥$€£]?\d+(?:,\d{3})*(?:\.\d+)*(?:[%‰]|[万亿]?元)?")


def important_tokens(text: str) -> Counter:
    text = normalize(text.replace("，", "、"))  # A Chinese comma separates values, not thousands.
    text = re.sub(r"(?<=[¥$€£])\s+(?=\d)|(?<=\d)\s+(?=[%‰]|[万亿]?元)", "", text)
    text = re.sub(r"(?<=\d),(?:[ \t]*\n\s*)(?=\d{3}\b)", ",", text)
    return Counter(compact(match.group()) for match in IMPORTANT.finditer(text))


def inspect_content(manifest, texts, issues, warnings, focus):
    blocks = manifest.get("textBlocks", [])
    if not blocks:
        return
    # Match each table cell independently. Repeated headers, page numbers, and
    # text order differences must not make a correct report fail.
    expected = Counter()
    table_pages = defaultdict(set)
    pages = [compact(text) for text in texts]
    missing = []
    for index, block in enumerate(blocks, 1):
        raw = block["text"]
        expected.update(important_tokens(raw))
        value = compact(raw)
        if not value:
            continue
        hits = [i for i, page in enumerate(pages, 1) if value in page]
        if len(value) >= 5 and not hits:
            missing.append(index)
        table = block.get("table")
        if table is not None and len(hits) == 1:
            table_pages[table].add(hits[0])
            focus.add(hits[0])
    actual = important_tokens("\n".join(texts))
    absent = expected - actual
    if absent:
        issues.append(f"PDF 未找到以下数值或占位符（内容及缺失次数）{dict(absent.most_common(8))}")
    if missing:
        warnings.append(f"{len(missing)} 处文本可能跨页或缺失，请复核原稿段落或单元格（序号从 1 开始）{missing[:10]}")
    for table in manifest.get("wholeTables", []):
        if len(table_pages[table]) > 1:
            warnings.append(f"第 {table + 1} 张短表可能被拆分，请复核第 {sorted(table_pages[table])} 页")


def inspect_pdf(reader: PdfReader, manifest: dict, strict: bool, expect_links: bool) -> dict:
    page_count = len(reader.pages)
    if not page_count:
        raise RuntimeError("PDF has no pages")
    texts, counts, sizes, low, blank = [], [], [], [], []
    warnings, issues, failures = [], [], []
    focus = {1, page_count}
    raw_hits = defaultdict(list)
    code = "\n".join(manifest.get("codeLiterals", []))
    allowance = {name: len(rx.findall(code)) for name, rx in RAW_PATTERNS.items()}
    for i, page in enumerate(reader.pages, 1):
        drawn = False
        mono = False
        formula = False

        def operator(op, *_):
            nonlocal drawn
            if op in (b"Do", b"INLINE IMAGE", b"sh", b"S", b"B", b"f", b"f*"):
                drawn = True

        def fragment(part, cm, tm, font, size):
            nonlocal mono, formula
            if not font or not part.strip() or (mono and formula):
                return
            name = font.get("/BaseFont")
            # Chrome may use Type 3 subset fonts without /BaseFont.
            if not name and "/FontDescriptor" in font:
                name = font["/FontDescriptor"].get("/FontName")
            if name:
                mono |= bool(re.search(r"mono|consol|courier|cascadia|code", str(name), re.I))
                formula |= "KaTeX" in name

        text = page.extract_text(visitor_operand_before=operator, visitor_text=fragment) or ""
        texts.append(text)
        counts.append(len(compact(text)))
        sizes.append([round(float(page.mediabox.width), 2), round(float(page.mediabox.height), 2)])
        if drawn or mono or formula:
            focus.add(i)
        if counts[-1] < 40:
            low.append(i)
            focus.add(i)
            if not drawn and not counts[-1]:
                blank.append(i)
        for key, pattern in RAW_PATTERNS.items():
            if manifest.get("literalMath") and key in {"double_dollar", "latex_frac", "latex_times"}:
                continue
            matches = len(pattern.findall(text))
            if matches:
                allowed = min(matches, allowance[key])
                allowance[key] -= allowed
                if matches > allowed and (manifest or not mono):
                    raw_hits[key].append(i)
                    focus.add(i)

    a4 = all(abs(min(s) - 595.28) < 3 and abs(max(s) - 841.89) < 3 for s in sizes)
    if not a4:
        issues.append("PDF 含非 A4 页面")
    if blank:
        issues.append(f"空白页 {blank}")
    if raw_hits:
        issues.append(f"疑似未渲染的标记及页码 {dict(raw_hits)}")
    links = inspect_link_annotations(reader, manifest.get("externalLinks", []))
    required = max(int(expect_links), manifest.get("tocLinkCount", 0))
    link_errors = failures if expect_links else issues
    if links["distinct_internal"] < required:
        link_errors.append(f"目录需要 {required} 个内部目标，PDF 仅检出 {links['distinct_internal']} 个有效目标")
    if links["broken_internal_pages"]:
        link_errors.append(f"PDF 内部链接目标失效，页码 {links['broken_internal_pages']}")
    if links["missing_external"]:
        issues.append(f"PDF 缺失外链目标数 {links['missing_external']}")
    inspect_content(manifest, texts, issues, warnings, focus)
    (failures if strict else warnings).extend(issues)
    return {
        "pages": page_count, "encrypted": reader.is_encrypted, "a4_pages": a4,
        "page_sizes": sorted({tuple(size) for size in sizes}), "min_text_characters": min(counts),
        "max_text_characters": max(counts), "low_text_pages": low, "blank_pages": blank,
        "raw_marker_hits": dict(raw_hits), "link_annotations": links, "review_pages": sorted(focus),
        "warnings": warnings, "failures": failures,
    }


def main() -> int:
    args = parse_args()
    if not args.input_pdf.is_file() or args.input_pdf.stat().st_size == 0:
        raise FileNotFoundError(args.input_pdf)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    manifest = json.loads(args.manifest.read_text(encoding="utf-8-sig")) if args.manifest else {}
    reader = PdfReader(str(args.input_pdf))
    if reader.is_encrypted:
        reader.decrypt("")
    report = inspect_pdf(reader, manifest, args.strict, args.expect_internal_links)
    count = report["pages"]
    all_pages = list(range(1, count + 1))
    selected = {"all": all_pages, "sample": sample_pages(count),
                "review": report["review_pages"], "none": []}[args.render]
    sheet = args.out_dir / "contact-sheet.png"
    if args.render == "review" and len(selected) < count:
        with TemporaryDirectory(dir=args.out_dir) as tmp:
            thumbs = render_pages(args.input_pdf, Path(tmp), all_pages, min(args.dpi, 40))
            make_contact_sheet(thumbs, sheet)
        render_pages(args.input_pdf, args.out_dir, selected, args.dpi)
    elif selected:
        make_contact_sheet(render_pages(args.input_pdf, args.out_dir, selected, args.dpi), sheet)
    report.update(pdf=str(args.input_pdf.resolve()), bytes=args.input_pdf.stat().st_size,
                  rendered_pages=selected, contact_sheet=str(sheet.resolve()) if selected else None,
                  contact_pages=all_pages if args.render == "review" else selected)
    payload = json.dumps(report, ensure_ascii=False, indent=2)
    (args.out_dir / "qa-report.json").write_text(payload, encoding="utf-8")
    sys.stdout.buffer.write((payload + "\n").encode("utf-8"))
    return 2 if report["failures"] else 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"qa error: {exc}", file=sys.stderr)
        raise SystemExit(1)
