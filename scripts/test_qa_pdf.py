"""Run with python scripts/test_qa_pdf.py. Uses only synthetic documents."""
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from pypdf import PdfReader
from pypdf.generic import NameObject, TextStringObject
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen.canvas import Canvas

if __package__:
    from . import qa_pdf as qa
else:
    import qa_pdf as qa


def fixture(draw):
    stream = BytesIO()
    canvas = Canvas(stream, pagesize=A4)
    draw(canvas)
    canvas.save()
    return stream.getvalue()


def check(pdf, **manifest):
    return qa.inspect_pdf(PdfReader(BytesIO(pdf)), manifest, True, False)


class ContentTests(unittest.TestCase):
    def test_critical_text_counts_and_signed_amounts(self):
        text = "库存 12,345.60 万元，变化 −2.30％，保留【部门负责人】，ID 889, ID 889"
        manifest = {"textBlocks": [{"text": text}]}
        extracted = text.replace("−", "-").replace("部门", "部\n门").replace("％", "%")
        for sample, failure in [(extracted, False), (extracted.replace("889", "", 1), True),
                                (extracted.replace("负责人", ""), True),
                                (extracted.replace("万元", "元"), True),
                                (extracted.replace("-", ""), True), (extracted.replace("%", ""), True)]:
            with self.subTest(sample=sample):
                issues = []
                qa.inspect_content(manifest, [sample], issues, [], set())
                self.assertEqual(bool(issues), failure)

    def test_codes_with_chinese_commas_are_not_thousands(self):
        self.assertEqual(qa.important_tokens("01，03；12,345.00"),
                         qa.important_tokens("01， 03；12,345.00"))
        self.assertNotEqual(qa.important_tokens("12,345.00"), qa.important_tokens("12,345.01"))
        self.assertEqual(qa.important_tokens("￥ 123.45"), qa.important_tokens("¥123.45"))

    def test_table_split_is_a_warning_not_content_loss(self):
        blocks = [{"kind": "cell", "table": 0, "text": v} for v in ["编号", "单价 12", "单价 20"]]
        warnings, issues, focus = [], [], set()
        qa.inspect_content({"textBlocks": blocks, "wholeTables": [0]},
                           ["编号 单价 12", "编号 单价 20"], issues, warnings, focus)
        self.assertFalse(issues)
        self.assertTrue(warnings)
        self.assertEqual(focus, {1, 2})

    def test_code_markers_and_prose(self):
        def draw(c):
            c.setFont("Courier", 11)
            c.drawString(50, 740, "SELECT '**not bold**';")

        code = fixture(draw)
        self.assertFalse(check(code)["raw_marker_hits"])
        self.assertFalse(check(code, codeLiterals=["SELECT '**not bold**';"])["failures"])
        plain = fixture(lambda c: c.drawString(50, 740, "**broken bold**"))
        self.assertTrue(check(plain, textBlocks=[{"text": "broken bold"}])["failures"])

    def test_graphic_only_and_blank_page(self):
        chart = fixture(lambda c: c.circle(200, 400, 100))
        self.assertFalse(check(chart)["failures"])
        blank = fixture(lambda c: c.showPage())
        self.assertEqual(check(blank)["blank_pages"], [1])
        self.assertTrue(check(blank)["failures"])

    def test_links_real_destinations_and_encoded_queries(self):
        urls = [f"https://example.test/report?entry={i}&path=成品%26价格" for i in range(5)]

        def draw(c):
            c.bookmarkPage("title")
            c.drawString(50, 700, "Section title")
            c.linkAbsolute("Jump", "title", (20, 20, 40, 40))
            c.linkAbsolute("Duplicate", "title", (30, 30, 50, 50))
            for url in urls + urls[:1]:
                c.linkURL(url.replace("成品", "%E6%88%90%E5%93%81").replace("价格", "%E4%BB%B7%E6%A0%BC"),
                          (10, 10, 20, 20))

        pdf = fixture(draw)
        report = check(pdf, externalLinks=urls, tocLinkCount=1)
        self.assertFalse(report["failures"])
        self.assertEqual(report["link_annotations"]["distinct_external"], 5)
        self.assertTrue(check(pdf, externalLinks=urls + ["https://example.test/report?entry=6"])["failures"])
        self.assertTrue(check(pdf, tocLinkCount=2)["failures"])
        reader = PdfReader(BytesIO(pdf))
        link = reader.pages[0]["/Annots"][0].get_object()
        link[NameObject("/Dest")] = TextStringObject("absent")
        self.assertEqual(qa.inspect_link_annotations(reader)["broken_internal_pages"], [1])


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.pdf = self.root / "测试.pdf"

    def test_report_json_and_nonzero_exit(self):
        self.pdf.write_bytes(fixture(lambda c: c.drawString(72, 720, "Value 21")))
        manifest = self.root / "manifest.json"
        manifest.write_text('{"textBlocks":[{"text":"Value 22"}]}', encoding="utf-8")
        result = subprocess.run([sys.executable, "-B", qa.__file__, str(self.pdf), "--render", "none",
                                 "--manifest", str(manifest), "--out-dir", str(self.root), "--strict"],
                                capture_output=True, encoding="utf-8")
        self.assertEqual(result.returncode, 2, result.stderr)
        report = json.loads((self.root / "qa-report.json").read_text(encoding="utf-8"))
        self.assertEqual(json.loads(result.stdout), report)
        self.assertIn("22", str(report["failures"]))

    def test_review_batches_and_contact_sheet(self):
        try:
            qa.locate_pdftoppm()
        except FileNotFoundError:
            self.skipTest("Poppler is optional for text checks")

        def draw(c):
            for i in range(1, 12):
                c.drawString(50, 740, f"Long enough page for verification of selected pages {i}")
                c.showPage()

        self.pdf.write_bytes(fixture(draw))
        argv = [qa.__file__, str(self.pdf), "--render", "review", "--out-dir", str(self.root), "--dpi", "60"]
        with patch.object(sys, "argv", argv), patch.object(qa.subprocess, "run", wraps=subprocess.run) as render:
            with patch.object(sys, "stdout"):
                self.assertEqual(qa.main(), 0)
            self.assertEqual(render.call_count, 3)  # one thumbnail batch, two single high-res pages
        report = json.loads((self.root / "qa-report.json").read_text(encoding="utf-8"))
        self.assertEqual(report["contact_pages"], list(range(1, 12)))
        self.assertEqual(report["rendered_pages"], [1, 11])
        self.assertTrue(Path(report["contact_sheet"]).exists())
        self.assertEqual(sorted(p.name for p in self.root.glob("page-*.png")), ["page-001.png", "page-011.png"])


if __name__ == "__main__":
    unittest.main()
