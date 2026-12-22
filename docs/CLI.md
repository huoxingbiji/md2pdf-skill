# CLI 完整参考

## 命令格式

```text
node convert.mjs <input.md> [output.pdf] [options]
```

输入文件必须是 `.md`。显式提供输出路径时，扩展名必须是 `.pdf`。

## 参数

| 参数 | 默认值 | 说明 |
|---|---:|---|
| `--profile auto\|business\|technical\|simple` | `auto` | 自动选择，或指定商务、技术、简洁版式 |
| `--orientation auto\|portrait` | `auto` | 允许图表横页或强制全竖版 |
| `--chapter-pages` | 关闭 | 从第二个二级标题起另页，适合答辩、分节讲义 |
| `--qa strict\|off` | `strict` | 默认用 Python 核对候选文件。关闭时只能输出到新文件，不用于正式复核 |
| `--review-dir <父目录>` | 无 | 创建独立预览目录，输出候选 PDF、全页缩略图、重点页面与质检结果，暂不替换目标 |
| `--publish-reviewed <预览目录>` | 无 | 复查上次预览记录及文件，交付已检查的 PDF，无需重新转换 |
| `--verbose` | 关闭 | 附加 Markdown 结构、组件数量、临时 HTML 字节数等诊断 |
| `--toc off\|on\|auto` | `off` | 关闭、强制生成或按长度自动生成可点击目录 |
| `--highlight auto\|off` | `auto` | 启用语言识别和语法着色，或按纯文本显示代码 |
| `--math auto\|off` | `auto` | 启用 KaTeX 公式识别，或保留 `$` 文本 |
| `--repair-markdown safe\|off` | `safe` | 修复明确安全的加粗标记内部空格 |
| `--diagram auto\|normal\|full-page` | `auto` | Mermaid 自适应、普通正文或整页模式 |
| `--date-folder` | 关闭 | 未给出输出路径时，写入源文件旁的当天日期文件夹 |
| `--watermark <text>` | 无 | 向每页内容流合并重复水印 |
| `--watermark-opacity <0..1>` | `0.12` | 水印透明度 |
| `--watermark-angle <-180..180>` | `-35` | 水印旋转角度 |
| `--owner-password-env <name>` | 无 | 从指定环境变量读取 PDF 所有者密码 |
| `--header-footer on\|off` | `on` | 显示或隐藏页脚中的文档标题与页码 |
| `--help` | — | 显示帮助 |

## 输出路径规则

1. 指定 `output.pdf` 时始终使用该路径；
2. 未指定输出路径且使用 `--date-folder` 时，输出到 `源目录/YYYY-MM-DD/同名.pdf`；
3. 两者都未指定时，输出到源文件旁的同名 PDF；
4. 默认通过自动检查并复查源文件后替换同名文件；
5. Windows 上目标文件被阅读器占用时，回退为 `_new.pdf`，并在日志中提示真实路径。

## 预览和交付

```powershell
node .\convert.mjs report.md report.pdf --profile business --review-dir "$env:TEMP"
# 检查程序返回的具体 review-... 目录中的联系表和重点页，再交付
node .\convert.mjs report.md report.pdf --publish-reviewed "<返回的预览目录>"
```

两个命令使用同一输入及输出位置。目录、水印和排版参数只在第一步指定。原稿、引用的本地图片或候选文件变化时请重新预览。预览保存原文片段和资源路径，按原稿的敏感程度保管。交付后清理本轮生成的预览文件。直接转换也会先生成候选并自动检查，不含人工看图环节。

## 目录模式

```bash
node convert.mjs report.md report.pdf --toc on
```

- `off`：不临时添加目录；源 Markdown 自带的内容保持不变；
- `on`：文档没有目录标题时临时插入目录；
- `auto`：文档超过 500 行且没有目录时临时插入目录。

生成目录会为标题建立稳定锚点。重复标题依次添加 `-2`、`-3` 等后缀；目录条目在 PDF 中保存为内部链接注释。

## 代码高亮

```bash
node convert.mjs report.md report.pdf --highlight auto
```

显式语言优先，例如：

````markdown
```python
print("hello")
```
````

常用别名会自动规范化，例如 `py`、`js`、`ts`、`ps1`、`sh` 和 `yml`。未声明语言时，只在内容长度和识别置信度达到门槛后自动着色。未知语言会保留代码内容，并按纯文本渲染。

## 公式

```bash
node convert.mjs metrics.md metrics.pdf --math auto
```

块公式使用 `$$...$$`。行内公式只在内容看起来确实是数学表达式时处理，降低货币符号等普通文本被误识别的概率。

未配对的 `$$` 或 KaTeX 解析错误会停止转换。

## Mermaid 布局

```bash
node convert.mjs workflow.md workflow.pdf --diagram auto
```

- `auto`：按 SVG 尺寸、宽高比和节点数选择；
- `normal`：所有图都作为普通正文内容；
- `full-page`：所有图都独占页面，宽图自动使用 A4 横向页。

单个图可在围栏信息中覆盖全局模式：

````markdown
```mermaid full-page
flowchart LR
  A --> B
```
````

## 水印和权限保护

所有者密码只允许通过环境变量读取：

```powershell
$env:MD2PDF_OWNER_PASSWORD = '<密码>'
node .\convert.mjs input.md output.pdf `
  --watermark "ACME" `
  --watermark-opacity 0.12 `
  --watermark-angle -35 `
  --owner-password-env MD2PDF_OWNER_PASSWORD
Remove-Item Env:MD2PDF_OWNER_PASSWORD
```

默认允许打开、打印和复制，但限制普通阅读器中的修改、批注、表单填写和页面重组。

## 环境变量

| 环境变量 | 用途 |
|---|---|
| `MD2PDF_BROWSER` | 指定 Chrome 或 Edge 可执行文件 |
| `MD2PDF_PYTHON` | 指定质检和后处理使用的 Python |
| 用户自定义名称 | 通过 `--owner-password-env` 指定所有者密码变量名 |

## 日志与失败条件

默认报告版式、页数、路径和需要复核的异常，使用 `--verbose` 查看详细统计。

以下情况会返回非零退出码：

- 输入或输出扩展名不正确；
- 代码围栏或 `$$` 未闭合；
- KaTeX 或 Mermaid 渲染失败；
- 图片无法加载；
- 生成的文内链接没有对应标题；
- 浏览器、Python 或后处理依赖不可用；
- 源 Markdown 在转换期间发生变化。

## QA 命令

```text
python scripts/qa_pdf.py <input.pdf> --out-dir <dir> [options]
```

| 参数 | 默认值 | 说明 |
|---|---:|---|
| `--render all\|sample\|review\|none` | `sample` | 全部、抽样、全页缩略图和重点页高清或仅提取内容 |
| `--dpi <number>` | `100` | PNG 渲染分辨率 |
| `--strict` | 关闭 | 对空白页、非 A4、失效目标和清单内的关键缺失返回非零。少字页单列复核 |
| `--expect-internal-links` | 关闭 | PDF 没有内部链接注释时直接失败 |

通过 `--manifest <manifest.json>` 提供预览清单，核对关键数字、占位符及外链，识别合法代码标记。普通文本未匹配和短表疑似拆页等情况需人工复核。未提供清单时无法逐项核对原文。链接核验只比较目标，不访问站点。
