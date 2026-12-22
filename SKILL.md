---
name: md2pdf
description: 将 Markdown 转成可交付的中文 PDF，支持商务表格、技术长文、流程图、公式和可点击目录。用于转换与排版验收，不用于编辑 PDF 原稿。
---

# Markdown 转 PDF

保留源文件、正文、数字、【占位符】、勾选状态、代码和链接。用户明确要求内容修改时单独处理。版式调整只作用在渲染过程中或临时副本中。

## 选择输入和版式

- 优先使用用户指定的文件和路径。默认输出源文件旁的同名 PDF。用户要求按日期放置时使用 `--date-folder`，要求附原稿才额外复制。
- 尊重目录选择。超过 500 行、没有目录、也未说明是否需要时，先问一次。默认 `--toc off`，明确需要则 `--toc on`。
- 默认自动选版式。明确要求时用 `--profile business`（商务报告）、`technical`（技术文档）或 `simple`（简洁正文）。要求全竖版加 `--orientation portrait`。需要逐题或按章翻阅时用 `--chapter-pages`，首节可与文首说明同页。
- 在本技能目录运行命令。安装和依赖见[安装说明](docs/INSTALLATION.md)，详细参数见[命令参考](docs/CLI.md)。

## 生成、查看、交付

先输出候选版。使用本次任务的临时父目录，并保留控制台返回的具体 `review-...` 路径。

```powershell
node .\convert.mjs "D:\path\report.md" "D:\path\report.pdf" --review-dir "$env:TEMP" --toc off
```

1. 查看 `contact-sheet.png` 全页缩略图、`qa-report.json` 的提示和重点页高清 PNG。核对图表、表头、公式、分页、中文和脚注，尤其是数字、占位符、链接目标与图中关系。自动检测不能判断所有裁切、连线交叉或业务含义。
2. 如需补看其他页、调整排版或排查错误，见[复核和排错](references/options.md)。发现问题先修正并重新预览，避免覆盖上次成功的正式版。
3. 视觉检查通过后，在同一输入和输出路径上交付已核对的候选文件。再次核对目录、文件名和实际输出。不要把预览目录里的 PDF 当正式件。

```powershell
node .\convert.mjs "D:\path\report.md" "D:\path\report.pdf" --publish-reviewed "<上一步返回的预览目录>"
```

源稿或候选内容变化时重新生成。若目标被占用，按程序给出的实际路径说明。只清理本任务产生的临时文件。回复以成品链接、页数及重要检查结果为主，有差异、未核实内容或异常再单列。
