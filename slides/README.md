# 项目答辩演示稿（Slides）使用说明

本目录包含自包含的 HTML 演示稿 `index.html`（零外部依赖，风格呼应项目的 Lain 深色终端主题），双击或通过浏览器打开即可直接放映。

## 放映与快捷键

1. 在任意现代浏览器（Chrome / Edge / Safari / Firefox）中打开 `slides/index.html`（也可以用任意静态文件服务器托管仓库根目录后访问 `/slides/index.html`）。
2. 快捷键：
   - `→` / `Space` / `Enter` / `PageDown`：下一页
   - `←` / `Backspace` / `PageUp`：上一页
   - `Home` / `End`：首页 / 末页
   - `F`：进入或退出全屏
   - `P`：打开浏览器打印对话框导出 PDF（勾选「背景图形」即可保留深色终端主题）
3. URL 支持页码锚点（如 `index.html#6`），方便在录屏时直接跳到「消融实验结果」等指定页。

## 合并后替换演示截图

第 10、11 页已预留 5 个截图位，图片默认按相对路径加载 `../docs/shots/` 下的文件；文件尚不存在时会自动显示占位框，文件就位后刷新页面即可生效：

| 幻灯片 | 预期文件路径 | 对应工作线 | 建议内容 |
| --- | --- | --- | --- |
| 第 10 页（左） | `docs/shots/a-login.png` | 工作线 A | 登录页与真实覆盖网络入网序列动画 |
| 第 10 页（中） | `docs/shots/a-chat-mutsumi.png` | 工作线 A | 公共群聊、若叶睦回复、授权按钮与工具调用记录 |
| 第 10 页（右） | `docs/shots/a-ai-room.png` | 工作线 A | 多 AI 协作室并行发言树 / 移动端抽屉适配 |
| 第 11 页（左） | `docs/shots/b-topology.png` | 工作线 B | 网络拓扑实时视图（包动画、ICMP 与计数） |
| 第 11 页（右） | `docs/shots/d-ops-confirm.png` | 工作线 D | bt 运维对话闭环（只读巡检 + 二次确认 token） |

如果各工作线产出的实际文件名不同，直接修改 `slides/index.html` 中对应 `<img src="../docs/shots/...">` 的路径，或将最终选定的截图按上表命名放入 `docs/shots/` 即可。

## 数据来源说明

演示稿中所有协议参数、公式与消融基准数据均严格取自 [`docs/network-optimization.md`](../docs/network-optimization.md)（2026-12-06 实测）与 [`README.md`](../README.md)，未作任何推算或编造。
