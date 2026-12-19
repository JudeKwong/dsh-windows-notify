# DSH Windows 通知

DeepSeek Harness 的 Windows 通知插件：任务跑完、AI 需要你回答或确认、执行出错时，在本机右下角弹一条系统通知，点一下通知就能直接跳回对应的会话。

> 版本 **1.0.0** · 仅 Windows 10 / 11 · DeepSeek Harness **0.3.0-rc.4** 起

## 功能

| 时机 | 通知 |
| --- | --- |
| 一轮任务做完 | **任务完成** + 会话标题 + 回复最后一段的摘要 |
| AI 提问 / 需要你确认 | **AI 需要你回答** / **AI 需要你确认** + 问题原文 |
| 工具调用等你授权 | **AI 需要你确认** + 申请理由 |
| 执行出错 | **AI 出错了** + 失败信息 |
| 回合被中断 | **任务被中断** |

通知以桌面版自己的身份（`com.deepseek.dsh`）发出，所以标题显示为 **DeepSeek Harness** 并带应用图标，错过的通知留在操作中心里可以回看。你自己取消的回合、fork、以及应用中途退出都不会响。

## 安装

1. 到 [Releases](https://github.com/JudeKwong/dsh-windows-notify/releases/latest) 下载 `dsh-windows-notify-1.0.0-windows-plugin.zip` 并解压，或者直接 `git clone` 本仓库
2. 打开 DeepSeek Harness → **插件** → **添加插件** → 选择解压出来的文件夹（含 `package.json` 的那一层）
3. 装好后在插件页能看到一行「Windows 通知」，保持启用即可

也可以只拷文件夹到任意位置再用「添加插件」指向它；插件是纯源码包，没有构建步骤，也不需要 `npm install`。

## 点通知回到会话

点通知正文或 **打开对话** 按钮，会把窗口抬到最前面并切到那条会话；应用没开着时会先启动再跳过去。

Windows 不会把 toast 的点击交回给运行中的插件进程（通知属于桌面版的身份），所以插件自己搭了一条回路：

1. 通知带 `activationType="protocol"` 与 `dsh-notify://open?session=<id>`
2. 首次启用时，插件把 `click.vbs` 拷到 `%LOCALAPPDATA%\dsh-windows-notify\`，并在 `HKCU\Software\Classes\dsh-notify` 里注册为当前用户的协议处理器（不需要管理员）；被点到时它把会话 id 写进 `pending.txt`，再调桌面版自己的 `dsh://open` 把窗口抬起或启动
3. 插件在 Host 侧提供 `/dsh-notify/pending`，浏览器侧每 1.5 秒问一次，拿到 id 就调 `uiWorkspace.openSession()` 切过去

注册项在停用插件后**不会自动删除**，这样操作中心里的旧通知点开仍然有效。要彻底清掉：

```powershell
Remove-Item -Recurse 'HKCU:\Software\Classes\dsh-notify'
Remove-Item -Recurse "$env:LOCALAPPDATA\dsh-windows-notify"
```

## 配置

配置就在插件的行里，改 `cordis.patch.yml` 后到插件页 reload 该行即可生效。整份 `config` 会被替换，所以想改哪项就把整个 `config` 一起保留。

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `onTurnComplete` | `true` | 任务完成时提醒 |
| `onQuestion` | `true` | AI 提问或要你确认时提醒 |
| `onApproval` | `true` | 工具调用等你授权时提醒 |
| `onError` | `true` | 出错时提醒（含回合外失败） |
| `onBlocked` | `true` | 回合被中断时提醒 |
| `includeExcerpt` | `true` | 完成通知里附一行的回复摘要 |
| `sound` | `true` | 播放系统提示音 |
| `language` | `auto` | `auto` / `zh` / `en`，`auto` 跟随系统语言 |
| `ignoreSubagents` | `true` | 不提醒子代理、工作流等内部子会话 |
| `minTurnMs` | `5000` | 短于这个毫秒数的回合不提醒；`0` 表示每条都提醒 |
| `maxChars` | `180` | 摘要、问题或错误文本的字数上限 |
| `appId` | `com.deepseek.dsh` | 通知使用的应用身份 |
| `clickToOpen` | `true` | 点击跳转；设为 `false` 则只弹通知、不再注册协议 |
| `selfTest` | `false` | 插件加载时弹三条样例，用于确认通知通道 |

## 通知没弹出？

1. 插件页里这一行是启用的
2. 系统设置 → 系统 → 通知里有 DeepSeek Harness，且专注助手/勿扰没拦
3. 打开通知中心看看，通知可能已经弹出过
4. 把 `selfTest` 设为 `true` 并 reload，两秒内应出现三条样例
5. 仍无反应时看插件日志里的 `dsh-windows-notify` 警告；也可用 `tools/toast-history.ps1` 读回通知历史

## 局限

- 仅 Windows；其他平台插件保持静默
- 需要系统通知开启，并被专注助手放行
- 每条通知会起一个隐藏的 `powershell.exe`，约 1 秒出现
- 点击最多约 2 秒生效；页面完全没开时，点击最多等 2 分钟（超时丢弃）
- 只对当前桌面窗口生效，远端或浏览器里的会话收不到
- 应用关闭期间不会补发通知
- `engines.dsh` 锁定当前正式版；DSH 大版本升级后若插件不再加载，更新这个版本区间即可

## 开发

插件是纯 ESM 源码包，无构建、无第三方依赖：

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 侧：监听会话事件、构造通知、点击路由、协议注册 |
| `client.js` | 客户端半区：轮询点击并跳转会话 |
| `click.vbs` | 通知点击的协议处理器 |
| `cordis.patch.yml` | 插件行与默认配置 |
| `locale/`、`icon.svg` | 插件页显示的文案与图标 |

## 许可

[MIT](LICENSE)