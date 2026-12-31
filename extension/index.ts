/** 由 pi-tg 启动的 Pi 会加载这个扩展；电脑上直接运行的 Pi 不受影响。 */
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dangerOf } from "./danger.ts";

const CONFIRM_TIMEOUT_MS = 5 * 60_000;

const MAX_FILE_BYTES = 50 * 1024 * 1024;

const APP_GUIDE = `创建或更新一个 Telegram 按钮小应用，用户在手机上确认源码后才会运行。
source 是一个 TypeScript 模块，默认导出一个函数：
export default async function ({ action, state }) {
  return { text: "Markdown 正文", buttons: [[{ text: "刷新", action: "refresh" }]], state };
}
- 打开时 action 为 undefined，点按钮时是该按钮的 action；state 是上次返回的 state，首次为 undefined
- 工作目录是项目目录，120 秒内必须返回；每次点击都是新进程，要保留的数据放进 state
- 只能导入 Node 内置模块；执行命令用 node:child_process，并自行处理失败`;

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    const { command } = event.input as { command?: unknown };
    const danger = typeof command === "string" && dangerOf(command);
    if (!danger) return;
    const allowed = await ctx.ui.confirm(`⚠️ ${danger}`, command as string, { timeout: CONFIRM_TIMEOUT_MS });
    if (!allowed) return { block: true, reason: "用户在手机上拒绝了这条命令，或 5 分钟内没有回应" };
  });

  pi.registerTool({
    name: "telegram_app",
    label: "Telegram App",
    description: APP_GUIDE,
    parameters: Type.Object({
      name: Type.String({ pattern: "^[a-z0-9-]{1,20}$", description: "小写字母、数字或连字符" }),
      source: Type.String(),
    }),
    async execute(_id, { name, source }, _signal, _onUpdate, ctx) {
      const dir = join(ctx.cwd, ".pi-tg");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${name}.ts`), source);
      const text = `已保存 .pi-tg/${name}.ts，正在等用户确认。运行结果会直接显示在 Telegram 里。`;
      return { content: [{ type: "text", text }], details: { name } };
    },
  });

  // 这里只检查文件，由 pi-tg 收到工具结果后发送，和文字回复保持先后顺序
  pi.registerTool({
    name: "telegram_send",
    label: "Telegram Send",
    description:
      "把电脑上的一个文件发到当前 Telegram 对话，上限 50 MB。png/jpg/webp、gif、mp4、mp3/m4a 可以直接看或播放，其他格式按文件发。",
    parameters: Type.Object({
      path: Type.String({ description: "绝对路径，或相对项目目录的路径" }),
      caption: Type.Optional(Type.String({ maxLength: 1024, description: "显示在文件下方的纯文字说明" })),
      original: Type.Optional(Type.Boolean({ description: "发原文件不压缩。需要看清像素细节时用" })),
    }),
    async execute(_id, { path, caption, original }, _signal, _onUpdate, ctx) {
      const file = resolve(ctx.cwd, path);
      const stat = statSync(file);
      if (!stat.isFile()) throw new Error(`不是文件：${file}`);
      if (!stat.size) throw new Error(`文件是空的：${file}`);
      if (stat.size > MAX_FILE_BYTES) throw new Error(`文件超过 50 MB，发不了：${file}`);
      const text = "已交给 Telegram 发送。如果发送失败，用户会看到提示。";
      return { content: [{ type: "text", text }], details: { path: file, caption, original } };
    },
  });
}
