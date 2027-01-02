# pi-tg

在 Telegram 里使用 [Pi](https://pi.dev)。每个话题对应一个项目，各有独立的 Pi 进程和会话。

## 开始使用

```sh
npm install
npm run setup             # 填 bot token，并用一次性链接确认主人身份
npm start                 # 前台运行
npm run service install   # 或设为开机自启；还有 uninstall / restart / logs
```

配置和状态保存在 `~/.config/pi-tg/`，仅本人可读。同一个 bot 只能有一个程序在运行。

## 用法

| 操作 | 效果 |
|---|---|
| `/new 名字` | 新开话题并打开项目，没有就询问是否新建 |
| 在空话题里直接发消息 | 先选项目，再把消息交给 Pi |
| 运行中继续发消息 | 插话，Pi 会在当前步骤后看到 |
| `/btw 问题` | 新开话题做旁会话，带上当前上下文，不打断原任务 |
| `/back` | 在旁会话里用，把结论总结后带回原话题 |
| `/apps` | 打开小应用 |
| `/stop` `/reset` `/status` `/close` | 停止、新会话、状态、关闭 |
| `/model` `/think` `/compact` | 换模型、调思考强度、压缩上下文 |
| 其他斜杠命令 | 交给 Pi。菜单里的名字会自动还原，例如 `/skill_my_tool` → `/skill:my-tool` |

支持文字、图片和语音。Pi 装有 `generate_image`、`edit_image` 工具时，做好的图片会自动发到话题里；电脑上已有的图片、视频、音频和其他文件，让 Pi 发过来就行，单个上限 50 MB。发视频时用 `ffprobe`（随 ffmpeg 安装）读取宽高，没装也能发，但大的竖屏视频可能会被压扁。`/close` 会给出在电脑上接着聊的命令，旁会话的话题会一并删除；不要在两边同时打开同一个会话。

## 语音

语音在本机用 Whisper 转成文字，回显后交给 Pi。需要先安装：

```sh
brew install ffmpeg whisper-cpp
curl -L --create-dirs -o ~/.cache/whisper/ggml-large-v3-turbo.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin
curl -L -o ~/.cache/whisper/ggml-silero-v5.1.2.bin \
  https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin
```

换模型用环境变量 `PI_TG_WHISPER_MODEL` 指定文件路径。

## 小应用

告诉 Pi 想要什么按钮，它会写好 `<项目>/.pi-tg/<名字>.ts`：

```ts
export default async function ({ action, state = 0 }) {
  const count = action === "add" ? state + 1 : state;
  return { text: `计数 ${count}`, buttons: [[{ text: "加一", action: "add" }]], state: count };
}
```

源码要在手机上批准后才运行，改动后需重新批准。每次点击都在独立进程里运行，结束时会连同它启动的子进程一起关闭，所以不能用来启动常驻服务。

## 代码结构

```
Telegram ─ telegram.ts ─ hub.ts ─┬─ commands.ts   斜杠命令
                                 ├─ menu.ts       命令菜单，转换 Pi 的命令名
                                 ├─ instance.ts   一个话题的 Pi（pi.ts 管进程，activity.ts 显示进度）
                                 ├─ voice.ts      本地语音转文字
                                 ├─ video.ts      读取视频宽高和时长
                                 ├─ dialogs.ts    按钮确认和文字输入
                                 └─ apps.ts       小应用（app-runner.ts 是子进程入口）
extension/                       加载到 Pi 里：危险命令拦截，telegram_app、telegram_send 工具
```

常见扩展：

- Pi 自带的界面命令（如 `/settings`）在远程模式下不可用，需要的话按 `/model` 的写法加
- 加命令：`src/commands.ts` 加一项，菜单自动更新
- 加危险命令规则：`extension/danger.ts` 加一行
- 给模型加工具：`extension/index.ts` 里 `pi.registerTool`

## 安全边界

- 只响应主人在私聊里的消息。能登录你 Telegram 账号的人就能操作这台电脑，请打开两步验证。
- 危险命令确认靠规则匹配，用来防误操作，**不是沙箱**。Pi 仍拥有你的全部用户权限。
- 删除系统临时目录（`/tmp`、`/var/folders/…/T`）里的具体路径不需要确认，按位置判断，不看是谁创建的。
- bot 聊天不是端到端加密，内容会经过 Telegram 服务器。

## 开发

```sh
npm run check        # 类型检查
npm test             # 假 Telegram + 假 Pi
node test/live.ts    # 假 Telegram + 真实 Pi 和模型
```
