import { join } from "node:path";
import type { JsonAgentSessionEvent, RpcCommand } from "@earendil-works/pi-coding-agent";
import { Activity } from "./activity.ts";
import type { Dialogs } from "./dialogs.ts";
import { restoreCommand } from "./menu.ts";
import { type Data, type PiCommand, PiProcess } from "./pi.ts";
import type { FileOptions, Telegram } from "./telegram.ts";

const EXTENSION = join(import.meta.dirname, "../extension/index.ts");
const PHONE_HINT =
  "用户正在手机上通过 Telegram 和你对话。回复尽量简短，先说结论。需要重复执行的操作可以用 telegram_app 做成按钮。generate_image 和 edit_image 成功后，图片会自动发到对话里；其他图片、视频、音频和文件要给用户看时，用 telegram_send 发送。";
const IMAGE_TOOLS = new Set(["generate_image", "edit_image"]);

// 分叉会带上原话题没做完的任务，不说明的话模型会接着做
const ASIDE_HINT = "（这是从原话题分出来的旁会话。原来的任务仍在原话题里进行，不要接着做，只处理下面的内容。）";

type Prompt = Extract<RpcCommand, { type: "prompt" }>;
type Images = Prompt["images"];

export interface InstanceOptions {
  telegram: Telegram;
  dialogs: Dialogs;
  thread: number;
  cwd: string;
  sessionId: string;
  piCommand: string;
  /** 首次启动时从这个会话分叉，用于旁会话 */
  forkFrom?: string;
  /** 模型用 telegram_app 写好了一个小应用 */
  onApp(name: string): void;
  /** Pi 自己换了会话，例如扩展命令 /handoff */
  onSession(id: string): void;
  /** Pi 启动后报告它支持的命令 */
  onCommands(commands: PiCommand[]): void;
}

/** 一个话题里的 Pi。收到第一条消息才启动进程，意外退出后下一条消息会自动重启并接着原会话。 */
export class Instance {
  readonly #options: InstanceOptions;
  readonly #activity: Activity;
  #pi: PiProcess | undefined;
  #sessionId: string;
  #lastError: string | undefined;
  #forkFrom: string | undefined;
  #aside: boolean;
  #lastText = "";
  /** 正在等这一轮的完整回答 */
  #answer: PromiseWithResolvers<string> | undefined;
  /** 保证回复按顺序送达 */
  #outbox: Promise<unknown> = Promise.resolve();

  constructor(options: InstanceOptions) {
    this.#options = options;
    this.#sessionId = options.sessionId;
    this.#forkFrom = options.forkFrom;
    this.#aside = options.forkFrom !== undefined;
    this.#activity = new Activity(options.telegram, options.thread);
  }

  async prompt(message: string, images?: Images): Promise<void> {
    if (message.startsWith("/")) {
      const { commands } = await this.request<"get_commands">({ type: "get_commands" });
      message = restoreCommand(message, commands);
    } else if (this.#aside) {
      this.#aside = false;
      message = `${ASIDE_HINT}\n\n${message}`;
    }
    await this.request<"prompt">({ type: "prompt", message, images, streamingBehavior: "steer" });
  }

  /** 提问并等到这一轮结束，返回最后一段回答。 */
  async ask(message: string): Promise<string> {
    const { isStreaming } = await this.request<"get_state">({ type: "get_state" });
    if (isStreaming || this.#answer) throw new Error("还在忙，等这一轮结束再试");
    const answer = (this.#answer = Promise.withResolvers<string>());
    this.#lastText = "";
    try {
      const [text] = await Promise.all([answer.promise, this.prompt(message)]);
      return text;
    } finally {
      this.#answer = undefined;
    }
  }

  /** 新开的旁会话还没有聊过内容 */
  get untouched(): boolean {
    return this.#aside;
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
    const { piCommand, cwd, dialogs, thread } = this.#options;
    const args = ["--session-id", this.#sessionId, "--extension", EXTENSION, "--append-system-prompt", PHONE_HINT];
    // 只分叉一次：会话已存在时再带 --fork 会报错
    if (this.#forkFrom) args.push("--fork", this.#forkFrom);
    this.#forkFrom = undefined;
    const pi = new PiProcess(piCommand, args, cwd);
    pi.on("event", (event) => this.#handle(event));
    pi.on("ui", async (request) => {
      const response = await dialogs.forward(thread, request).catch(console.error);
      if (response) pi.reply(response);
    });
    pi.on("exit", (reason) => {
      this.#activity.stop();
      this.#answer?.reject(new Error("Pi 已退出"));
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

  /** 换会话没有专门的事件，所以每轮开始时核对；不跟上的话，重启后会回到旧会话。 */
  async #followSession(): Promise<void> {
    const pi = this.#pi;
    const state = await pi?.request<"get_state">({ type: "get_state" });
    if (!state || this.#pi !== pi || state.sessionId === this.#sessionId) return;
    this.#sessionId = state.sessionId;
    this.#options.onSession(state.sessionId);
  }

  #handle(event: JsonAgentSessionEvent): void {
    switch (event.type) {
      case "agent_start":
        this.#activity.start();
        this.#followSession().catch(console.error);
        break;
      case "tool_execution_start":
        this.#activity.add(describe(event.toolName, event.args));
        break;
      case "tool_execution_end":
        if (event.toolName === "telegram_app" && !event.isError) this.#options.onApp(event.result.details.name);
        if (event.toolName === "telegram_send" && !event.isError) this.#sendFile(event.result.details.path, event.result.details);
        if (IMAGE_TOOLS.has(event.toolName) && !event.isError) this.#sendImage(event.result.details);
        break;
      case "message_end": {
        const { message } = event;
        if (message.role !== "assistant") break;
        this.#lastError = message.stopReason === "error" ? (message.errorMessage ?? "未知错误") : undefined;
        const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
        if (text.trim()) {
          this.#lastText = text;
          this.#say(text);
        }
        break;
      }
      case "agent_settled":
        this.#activity.stop();
        if (this.#lastError || event.aborted || !this.#lastText) this.#answer?.reject(new Error("没有得到完整回答"));
        else this.#answer?.resolve(this.#lastText);
        // 出错后 Pi 会自动重试，到这里仍有错误才说明重试也失败了
        if (this.#lastError) this.#say(`⚠️ ${this.#lastError}`);
        else if (event.aborted) this.#say("⏹ 已停止");
        this.#lastError = undefined;
        break;
    }
  }

  /** 工具失败时也可能带 path（指向原图），有 bytes 才说明生成了新图。 */
  #sendImage({ path, bytes }: { path?: string; bytes?: number } = {}): void {
    if (path && bytes) this.#sendFile(path);
  }

  #sendFile(path: string, options?: FileOptions): void {
    const { telegram, thread } = this.#options;
    this.#outbox = this.#outbox
      .then(() => telegram.sendFile(thread, path, options))
      .catch((error: unknown) => {
        console.error(error);
        return telegram.send(thread, { markdown: `⚠️ 文件没有发出去，保存在电脑上：${path}` });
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
