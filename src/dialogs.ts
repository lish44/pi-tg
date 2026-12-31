import { randomBytes } from "node:crypto";
import type { RpcExtensionUIRequest, RpcExtensionUIResponse } from "@earendil-works/pi-coding-agent";
import { type Button, type Content, escapeHtml, type Telegram } from "./telegram.ts";

interface Question {
  title: string;
  /** 原样展示的正文，例如完整命令或源码 */
  body?: string;
  options: string[];
  timeoutMs?: number;
}

interface Open {
  thread: number;
  finish(answer: number | string | undefined): void;
  /** 等待文字回复，而不是点按钮 */
  wantsText: boolean;
}

export const BODY_LIMIT = 30_000;
const BUTTONS_PER_ROW = 2;

/** 把问题变成手机上的按钮或文字输入，并等待回答。 */
export class Dialogs {
  readonly #telegram: Telegram;
  // 键是随机的，模型无法猜出并伪造按钮
  readonly #open = new Map<string, Open>();

  constructor(telegram: Telegram) {
    this.#telegram = telegram;
  }

  /** 返回所选选项的序号；取消或超时返回 undefined。 */
  async ask(thread: number, { title, body, options, timeoutMs }: Question): Promise<number | undefined> {
    const key = randomBytes(6).toString("hex");
    const buttons = options.map((text, index) => ({ text, data: `ui:${key}:${index}` }));
    const question = render(title, body);
    const { answer, message } = await this.#wait(key, thread, question, rows(buttons), false, timeoutMs);
    const choice = typeof answer === "number" ? options[answer] : undefined;
    const result = render(`${title}\n→ ${choice ?? "已取消"}`, body);
    await this.#telegram.edit(message, result).catch(console.error);
    return choice === undefined ? undefined : (answer as number);
  }

  async askText(thread: number, title: string, body?: string, timeoutMs?: number): Promise<string | undefined> {
    const key = randomBytes(6).toString("hex");
    const cancel = [[{ text: "取消", data: `ui:${key}:0` }]];
    const question = render(`${title}\n（直接发消息回复）`, body);
    const { answer, message } = await this.#wait(key, thread, question, cancel, true, timeoutMs);
    await this.#telegram.edit(message, render(title, body)).catch(console.error);
    return typeof answer === "string" ? answer : undefined;
  }

  /** 处理按钮点击；问题已失效时返回 false。 */
  click(data: string): boolean {
    const [key = "", index] = data.split(":");
    const open = this.#open.get(key);
    open?.finish(open.wantsText ? undefined : Number(index));
    return open !== undefined;
  }

  /** 如果话题里正等着文字回复，就用这条消息作答。 */
  answerText(thread: number, text: string): boolean {
    const open = [...this.#open.values()].find((item) => item.thread === thread && item.wantsText);
    open?.finish(text);
    return open !== undefined;
  }

  cancel(thread: number): void {
    for (const open of this.#open.values()) if (open.thread === thread) open.finish(undefined);
  }

  /** 把 Pi 扩展的弹窗转到手机上。状态栏等终端专用请求返回 undefined。 */
  async forward(thread: number, request: RpcExtensionUIRequest): Promise<RpcExtensionUIResponse | undefined> {
    const { id } = request;
    const reply = (fields: object | undefined) =>
      ({ type: "extension_ui_response", id, ...(fields ?? { cancelled: true }) }) as RpcExtensionUIResponse;

    switch (request.method) {
      case "confirm": {
        const { title, message: body, timeout: timeoutMs } = request;
        const choice = await this.ask(thread, { title, body, options: ["✅ 允许", "❌ 拒绝"], timeoutMs });
        return reply(choice === undefined ? undefined : { confirmed: choice === 0 });
      }
      case "select": {
        const { title, options, timeout: timeoutMs } = request;
        const choice = await this.ask(thread, { title, options, timeoutMs });
        return reply(choice === undefined ? undefined : { value: options[choice] });
      }
      case "input": {
        const value = await this.askText(thread, request.title, request.placeholder, request.timeout);
        return reply(value === undefined ? undefined : { value });
      }
      case "editor": {
        const value = await this.askText(thread, request.title, request.prefill);
        return reply(value === undefined ? undefined : { value });
      }
      case "notify":
        await this.#telegram.send(thread, render(request.message));
        return undefined;
      default:
        return undefined;
    }
  }

  async #wait(
    key: string,
    thread: number,
    question: Content,
    buttons: Button[][],
    wantsText: boolean,
    timeoutMs?: number,
  ): Promise<{ answer: number | string | undefined; message: number }> {
    const { promise, resolve } = Promise.withResolvers<number | string | undefined>();
    const timer = timeoutMs ? setTimeout(resolve, timeoutMs, undefined) : undefined;
    this.#open.set(key, { thread, wantsText, finish: resolve });
    try {
      const message = await this.#telegram.send(thread, question, buttons);
      return { answer: await promise, message };
    } finally {
      clearTimeout(timer);
      this.#open.delete(key);
    }
  }
}

function render(title: string, body?: string): Content {
  const heading = title
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join("");
  if (!body) return { html: heading };
  const shown = body.length > BODY_LIMIT ? `${body.slice(0, BODY_LIMIT)}\n⚠️ 内容过长，后面未显示` : body;
  return { html: `${heading}<pre>${escapeHtml(shown)}</pre>` };
}

function rows(buttons: Button[]): Button[][] {
  const wide = buttons.some(({ text }) => text.length > 16);
  const size = wide ? 1 : BUTTONS_PER_ROW;
  return Array.from({ length: Math.ceil(buttons.length / size) }, (_, i) => buttons.slice(i * size, (i + 1) * size));
}
