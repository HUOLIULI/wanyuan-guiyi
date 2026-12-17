# 管理台字体

本目录只放控制台使用的自托管字体，页面不依赖 Google Fonts / jsDelivr 等外部 CDN。

| 文件 | 字体 | 用途 | 许可 |
|---|---|---|---|
| `misans.css` + `MiSansVF.*.woff2` | MiSans VF 5.0.0 | 中文正文、标题 | Apache-2.0，见 `MiSans-LICENSE.txt` |
| `JetBrainsMono-Regular.woff2` / `-Bold.woff2` | JetBrains Mono | 等宽编号、地址、指标 | SIL OFL 1.1，见 `OFL.txt` |

MiSans 的 woff2 按 Unicode 范围切片，浏览器只下载页面实际用到的切片。字体文件通过
`/admin/fonts/<name>` 读取，服务端只允许本目录下的 `.css` / `.woff2` / `.txt`。
