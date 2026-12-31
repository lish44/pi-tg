import { join } from "node:path";
import type { JsonAgentSessionEvent, RpcCommand } from "@earendil-works/pi-coding-agent";
import { Activity } from "./activity.ts";
import type { Dialogs } from "./dialogs.ts";
import { restoreCommand } from "./menu.ts";
import { type Data, type PiCommand, PiProcess } from "./pi.ts";
import type { Telegram } from "./telegram.ts";

const EXTENSION = join(import.meta.dirname, "../extension/index.ts");
const PHONE_HINT =
  "用户正在手机上通过 Telegram 和你对话。回复尽量简短，先说结论。需要重复执行的操作可以用 telegram_app 做成按钮。generate_image 和 edit_image 成功后，图片会自动发到对话里。";
const IMAGE_TOOLS = new Set(["generate_image", "edit_image"]);

type Prompt = Extract<RpcCommand, { type: "prompt" }>;
type Images = Prompt["images"];

export interface InstanceOptions {
  telegram: Telegram;
  dialogs: Dialogs;
  thread: number;
  cwd: string;
  sessionId: string;
  piCommand: string;
  /** 模型用 telegram_app 写好了一个小应用 */
  onApp(name: string): void;
  /** Pi 启动后报告它支持的命令 */
  onCommands(commands: PiCommand[]): void;
}

/** 一个话题里的 Pi。收到第一条消息才启动进程，意外退出后下一条消息会自动重启并接着原会话。 */
export class Instance {
  readonly #options: InstanceOptions;
  readonly #activity: Activity;
  #pi: PiProcess | undefined;
  #lastError: string | undefined;
  /** 保证回复按顺序送达 */
  #outbox: Promise<unknown> = Promise.resolve();

  constructor(options: InstanceOptions) {
    this.#options = options;
    this.#activity = new Activity(options.telegram, options.thread);
  }

  async prompt(message: string, images?: Images): Promise<void> {
    if (message.startsWith("/")) {
      const { commands } = await this.request<"get_commands">({ type: "get_commands" });
      message = restoreCommand(message, commands);
    }
    await this.request<"prompt">({ type: "prompt", message, images, streamingBehavior: "steer" });
  }

  /** 中止当前任务。先取消弹窗，否则 Pi 会一直等着回答。 */
  async abort(): Promise<void> {
    this.#options.dialogs.cancel(this.#options.thread);
    await this.#pi?.request<"abort">({ type: "abort" });
  }

  /** 直接调用 Pi 的 RPC 命令，需要时自动启动进程。 */
  request<C extends RpcCommand["type"]>(command: Extract<RpcCommand, { type: C }>): Promise<Data<C>> {
    return this.#start().request<C>(command);
  }

  get cwd(): string {
    return this.#options.cwd;
  }

  async close(): Promise<void> {
    this.#options.dialogs.cancel(this.#options.thread);
    const pi = this.#pi;
    this.#pi = undefined; // 先清空，让 exit 事件知道这是主动关闭
    await pi?.stop();
  }

  #start(): PiProcess {
    if (this.#pi) return this.#pi;
    const { piCommand, cwd, sessionId, dialogs, thread } = this.#options;
    const args = ["--session-id", sessionId, "--extension", EXTENSION, "--append-system-prompt", PHONE_HINT];
    const pi = new PiProcess(piCommand, args, cwd);
    pi.on("event", (event) => this.#handle(event));
    pi.on("ui", async (request) => {
      const response = await dialogs.forward(thread, request).catch(console.error);
      if (response) pi.reply(response);
    });
    pi.on("exit", (reason) => {
      this.#activity.stop();
      if (this.#pi !== pi) return;
      this.#pi = undefined;
      dialogs.cancel(thread);
      this.#say(`⚠️ Pi 意外退出，再发一条消息会自动重启。\n\n${reason}`);
    });
    this.#pi = pi;
    pi.request<"get_commands">({ type: "get_commands" })
      .then(({ commands }) => this.#options.onCommands(commands))
      .catch(() => {}); // 启动失败由 exit 事件提示
    return pi;
  }

  #handle(event: JsonAgentSessionEvent): void {
    switch (event.type) {
      case "agent_start":
        this.#activity.start();
        break;
      case "tool_execution_start":
        this.#activity.add(describe(event.toolName, event.args));
        break;
      case "tool_execution_end":
        if (event.toolName === "telegram_app" && !event.isError) this.#options.onApp(event.result.details.name);
        if (IMAGE_TOOLS.has(event.toolName) && !event.isError) this.#sendImage(event.result.details);
        break;
      case "message_end": {
        const { message } = event;
        if (message.role !== "assistant") break;
        this.#lastError = message.stopReason === "error" ? (message.errorMessage ?? "未知错误") : undefined;
        const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
        if (text.trim()) this.#say(text);
        break;
      }
      case "agent_settled":
        this.#activity.stop();
        // 出错后 Pi 会自动重试，到这里仍有错误才说明重试也失败了
        if (this.#lastError) this.#say(`⚠️ ${this.#lastError}`);
        else if (event.aborted) this.#say("⏹ 已停止");
        this.#lastError = undefined;
        break;
    }
  }

  /** 工具失败时也可能带 path（指向原图），有 bytes 才说明生成了新图。 */
  #sendImage({ path, bytes }: { path?: string; bytes?: number } = {}): void {
    if (!path || !bytes) return;
    const { telegram, thread } = this.#options;
    this.#outbox = this.#outbox
      .then(() => telegram.sendPhoto(thread, path))
      .catch((error: unknown) => {
        console.error(error);
        return telegram.send(thread, { markdown: `⚠️ 图片没有发出去，保存在电脑上：${path}` });
      })
      .catch(console.error);
  }

  #say(markdown: string): void {
    const { telegram, thread } = this.#options;
    this.#outbox = this.#outbox.then(() => telegram.send(thread, { markdown })).catch(console.error);
  }
}

function describe(tool: string, args: Record<string, unknown> = {}): string {
  const detail = args.command ?? args.path ?? args.query ?? "";
  return `${tool} ${String(detail).replace(/\s+/g, " ")}`.trim().slice(0, 120);
}
