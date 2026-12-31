import { escapeHtml, type Telegram } from "./telegram.ts";

const REFRESH_MS = 1_500;
const TYPING_MS = 4_500;
const MAX_LINES = 5;

/** 运行期间的进度提示：显示“正在输入”，并用一条消息滚动展示最近的工具调用。 */
export class Activity {
  readonly #telegram: Telegram;
  readonly #thread: number;
  #lines: string[] = [];
  #message: number | undefined;
  #refresh: NodeJS.Timeout | undefined;
  #typing: NodeJS.Timeout | undefined;
  /** 串行执行，避免“还没发出就要删除” */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(telegram: Telegram, thread: number) {
    this.#telegram = telegram;
    this.#thread = thread;
  }

  start(): void {
    if (this.#typing) return;
    const send = () => void this.#telegram.typing(this.#thread).catch(() => {});
    this.#typing = setInterval(send, TYPING_MS);
    send();
  }

  add(line: string): void {
    this.#lines = [...this.#lines, line].slice(-MAX_LINES);
    this.#refresh ??= setTimeout(() => {
      this.#refresh = undefined;
      this.#enqueue(() => this.#show());
    }, REFRESH_MS);
  }

  stop(): void {
    clearInterval(this.#typing);
    clearTimeout(this.#refresh);
    this.#typing = this.#refresh = undefined;
    this.#lines = [];
    this.#enqueue(async () => {
      const message = this.#message;
      this.#message = undefined;
      if (message) await this.#telegram.delete(message);
    });
  }

  async #show(): Promise<void> {
    if (!this.#lines.length) return;
    const content = { html: this.#lines.map((line) => `<p>🔧 ${escapeHtml(line)}</p>`).join("") };
    if (this.#message) await this.#telegram.edit(this.#message, content);
    else this.#message = await this.#telegram.send(this.#thread, content);
  }

  #enqueue(task: () => Promise<void>): void {
    this.#queue = this.#queue.then(task).catch(console.error);
  }
}
