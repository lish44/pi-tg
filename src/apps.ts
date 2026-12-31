import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BODY_LIMIT, type Dialogs } from "./dialogs.ts";
import type { State } from "./state.ts";
import type { Button, Telegram } from "./telegram.ts";

/** 小应用返回的界面 */
export interface View {
  /** Markdown 正文 */
  text: string;
  buttons?: { text: string; action: string }[][];
  /** 下次调用时原样传回，省略则保留原值 */
  state?: unknown;
}

/**
 * 小应用就是一个函数：打开时 action 为空，点按钮时是该按钮的 action。
 * 源码放在 <项目>/.pi-tg/<名字>.ts，默认导出这个函数。
 */
export type App = (input: { action?: string; state?: unknown }) => View | Promise<View>;

const RUNNER = join(import.meta.dirname, "app-runner.ts");
const TIMEOUT_MS = 120_000;
const NAME = /^[a-z0-9-]{1,20}$/;
const DATA_LIMIT = 64;

export class Apps {
  readonly #telegram: Telegram;
  readonly #dialogs: Dialogs;
  readonly #state: State;
  readonly #running = new Set<string>();

  constructor(telegram: Telegram, dialogs: Dialogs, state: State) {
    this.#telegram = telegram;
    this.#dialogs = dialogs;
    this.#state = state;
  }

  list(cwd: string): string[] {
    const dir = join(cwd, ".pi-tg");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((file) => file.endsWith(".ts"))
      .map((file) => file.slice(0, -3))
      .filter((name) => NAME.test(name));
  }

  /** 处理按钮点击，data 是 `名字:action`。 */
  async click(thread: number, cwd: string, data: string, message: number): Promise<void> {
    const separator = data.indexOf(":");
    await this.open(thread, cwd, data.slice(0, separator), data.slice(separator + 1), message);
  }

  /** 运行一次并显示界面；给出 message 时更新原消息，否则发新消息。 */
  async open(thread: number, cwd: string, name: string, action?: string, message?: number): Promise<void> {
    if (!NAME.test(name)) throw new Error("小应用名字无效");
    const path = join(cwd, ".pi-tg", `${name}.ts`);
    if (this.#running.has(path)) throw new Error("上一次操作还没完成");
    this.#running.add(path);
    try {
      const source = readFileSync(path, "utf8");
      if (!(await this.#approve(thread, path, name, source))) return;
      const record = this.#state.app(path);
      const view = await execute(source, cwd, { action, state: record?.state });
      const buttons = toButtons(name, view);
      if (record && view.state !== undefined) this.#state.saveApp(path, { ...record, state: view.state });
      const content = { markdown: view.text };
      if (message) await this.#telegram.edit(message, content, buttons);
      else await this.#telegram.send(thread, content, buttons);
    } finally {
      this.#running.delete(path);
    }
  }

  /** 源码有任何改动都要重新批准。 */
  async #approve(thread: number, path: string, name: string, source: string): Promise<boolean> {
    const hash = createHash("sha256").update(source).digest("hex");
    const record = this.#state.app(path);
    if (record?.approved === hash) return true;
    if (source.length > BODY_LIMIT) throw new Error("小应用源码过长，无法完整展示给你确认");
    const title = `${record ? "小应用有改动" : "新的小应用"}：${name}\n允许它在这台电脑上运行吗？`;
    const choice = await this.#dialogs.ask(thread, { title, body: source, options: ["✅ 允许", "❌ 拒绝"] });
    if (choice !== 0) return false;
    this.#state.saveApp(path, { approved: hash, state: record?.state });
    return true;
  }
}

/** 在独立进程里运行，崩溃或卡死都不影响主服务。传的是批准过的源码本身，而不是路径。 */
function execute(source: string, cwd: string, input: Parameters<App>[0]): Promise<View> {
  return new Promise((resolve, reject) => {
    const child = fork(RUNNER, { cwd, detached: true, stdio: "ignore", execArgv: [] });
    const timer = setTimeout(() => finish(new Error("小应用运行超时")), TIMEOUT_MS);
    const finish = (result: Error | View) => {
      clearTimeout(timer);
      if (result instanceof Error) reject(result);
      else resolve(result);
      killGroup(child.pid);
    };
    child.on("message", ({ view, error }: { view?: View; error?: string }) => {
      finish(view ?? new Error(error));
    });
    child.on("error", finish);
    child.on("exit", () => finish(new Error("小应用提前退出")));
    child.send({ source, input });
  });
}

/** 连同小应用启动的子进程一起结束。 */
function killGroup(pid: number | undefined): void {
  try {
    if (pid) process.kill(-pid, "SIGKILL");
  } catch {
    // 已经退出
  }
}

function toButtons(name: string, { text, buttons = [] }: View): Button[][] {
  if (typeof text !== "string" || !text.trim()) throw new Error("小应用没有返回 text");
  return buttons.map((row) =>
    row.map((button) => {
      const data = `app:${name}:${button.action}`;
      if (Buffer.byteLength(data) > DATA_LIMIT) throw new Error(`按钮 action 过长：${button.action}`);
      return { text: button.text, data };
    }),
  );
}
