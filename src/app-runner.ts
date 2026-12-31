/** 小应用子进程入口：接收源码和输入，运行一次，回传界面。 */
import { stripTypeScriptTypes } from "node:module";
import type { App } from "./apps.ts";

interface Job {
  source: string;
  input: Parameters<App>[0];
}

process.once("message", async ({ source, input }: Job) => {
  try {
    // 用 data: 网址加载，相对导入会失败，避免借此带入没有批准过的代码
    const code = Buffer.from(stripTypeScriptTypes(source)).toString("base64");
    const module = (await import(`data:text/javascript;base64,${code}`)) as { default: App };
    process.send?.({ view: await module.default(input) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.send?.({ error: message.replace(/data:text\/javascript;base64,[\w+/=]+/g, "小应用") });
  }
});
