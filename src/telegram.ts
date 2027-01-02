import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { videoInfo } from "./video.ts";

export interface Message {
  message_id: number;
  message_thread_id?: number;
  chat: { id: number; type: string };
  from?: { id: number };
  text?: string;
  caption?: string;
  photo?: { file_id: string }[];
  document?: object;
  voice?: { file_id: string };
}

export interface CallbackQuery {
  id: string;
  from: { id: number };
  message?: Message;
  data?: string;
}

export interface Update {
  update_id: number;
  message?: Message;
  callback_query?: CallbackQuery;
}

/** data 是点击后回传的数据，最长 64 字节；url 则直接打开链接 */
export type Button = { text: string; data: string } | { text: string; url: string };

/** markdown 用于模型输出；html 用于必须原样展示的内容（命令、源码） */
export type Content = { markdown: string } | { html: string };

const RICH_LIMIT = 32_000;
const TEXT_LIMIT = 4_096;
const POLL_SECONDS = 50;
const MAX_ATTEMPTS = 4;
const UPLOAD_MS = 120_000;
const PHOTO_BYTES = 10 * 1024 * 1024;

/** 能在聊天里直接看或播放的格式；其余按普通文件发 */
const MEDIA: Record<string, "photo" | "video" | "animation" | "audio"> = {
  ".png": "photo",
  ".jpg": "photo",
  ".jpeg": "photo",
  ".webp": "photo",
  ".gif": "animation",
  ".mp4": "video",
  ".mp3": "audio",
  ".m4a": "audio",
};

export interface FileOptions {
  caption?: string;
  /** 按普通文件发，不压缩 */
  original?: boolean;
}

export class TelegramError extends Error {
  readonly code: number;

  constructor(method: string, code: number, description: string) {
    super(`Telegram ${method}: ${code} ${description}`);
    this.code = code;
  }
}

/** Bot API 客户端，只和主人的私聊通信。thread 为 0 表示不在任何话题里。 */
export class Telegram {
  readonly #token: string;
  readonly #chat: number;
  readonly #base: string;

  constructor(token: string, chat: number, base = "https://api.telegram.org") {
    this.#token = token;
    this.#chat = chat;
    this.#base = base;
  }

  async call<T = unknown>(method: string, params: object = {}, signal?: AbortSignal): Promise<T> {
    // 上传文件要用表单，由 fetch 自己生成带分隔符的 content-type
    const upload = params instanceof FormData;
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(`${this.#base}/bot${this.#token}/${method}`, {
          method: "POST",
          headers: upload ? {} : { "content-type": "application/json" },
          body: upload ? params : JSON.stringify(params),
          signal: signal ?? AbortSignal.timeout(30_000),
        });
        const body = (await response.json()) as {
          ok: boolean;
          result: T;
          description?: string;
          parameters?: { retry_after?: number };
        };
        if (body.ok) return body.result;
        const retryAfter = body.parameters?.retry_after;
        if (!retryAfter || attempt >= MAX_ATTEMPTS) {
          throw new TelegramError(method, response.status, body.description ?? "");
        }
        await sleep(retryAfter * 1000);
      } catch (error) {
        // 网络错误的信息里可能带有含 token 的网址，所以不往外抛原始错误
        if (error instanceof TelegramError) throw error;
        if (signal?.aborted || attempt >= MAX_ATTEMPTS) throw new TelegramError(method, 0, "网络错误");
        await sleep(attempt * 1000);
      }
    }
  }

  /** 发送内容，过长自动分段，按钮放在最后一段。返回最后一条消息的 ID。 */
  async send(thread: number, content: Content, buttons?: Button[][]): Promise<number> {
    const parts = "markdown" in content ? split(content.markdown, RICH_LIMIT).map((markdown) => ({ markdown })) : [content];
    let id = 0;
    for (const [index, part] of parts.entries()) {
      id = await this.#sendPart(thread, part, index === parts.length - 1 ? buttons : undefined);
    }
    return id;
  }

  async #sendPart(thread: number, content: Content, buttons?: Button[][]): Promise<number> {
    const target = { chat_id: this.#chat, ...threadParam(thread) };
    try {
      const params = { ...target, rich_message: rich(content), ...keyboard(buttons) };
      return (await this.call<Message>("sendRichMessage", params)).message_id;
    } catch (error) {
      // 模型的 Markdown 不合规时退回纯文本，保证内容一定送达
      if (!("markdown" in content) || !(error instanceof TelegramError) || error.code !== 400) throw error;
      let id = 0;
      const chunks = split(content.markdown, TEXT_LIMIT);
      for (const [index, text] of chunks.entries()) {
        const params = { ...target, text, ...(index === chunks.length - 1 ? keyboard(buttons) : {}) };
        id = (await this.call<Message>("sendMessage", params)).message_id;
      }
      return id;
    }
  }

  /** 发送本地文件，上限 50 MB。图片、视频和音频可以在聊天里直接看或播放。 */
  async sendFile(thread: number, path: string, { caption, original }: FileOptions = {}): Promise<void> {
    const file = new Blob([await readFile(path)]);
    const upload = async (kind: string) => {
      const form = new FormData();
      form.append("chat_id", String(this.#chat));
      if (thread) form.append("message_thread_id", String(thread));
      if (caption) form.append("caption", caption);
      if (kind === "video") {
        form.append("supports_streaming", "true");
        // 视频大了 Telegram 不识别尺寸，当成 320×320，竖屏画面会被压扁
        for (const [key, value] of Object.entries(await videoInfo(path))) form.append(key, String(value));
      }
      form.append(kind, file, basename(path));
      const method = `send${kind[0]!.toUpperCase()}${kind.slice(1)}`;
      await this.call(method, form, AbortSignal.timeout(UPLOAD_MS));
    };
    const kind = (!original && MEDIA[extname(path).toLowerCase()]) || "document";
    if (kind !== "photo") return upload(kind);
    if (file.size > PHOTO_BYTES) return upload("document");
    try {
      await upload("photo");
    } catch (error) {
      // 尺寸或长宽比超限的图片不能当照片发，改按文件发
      if (!(error instanceof TelegramError) || error.code !== 400) throw error;
      await upload("document");
    }
  }

  async edit(message: number, content: Content, buttons?: Button[][]): Promise<void> {
    await this.call("editMessageText", {
      chat_id: this.#chat,
      message_id: message,
      rich_message: rich(content),
      ...keyboard(buttons),
    }).catch(ignoreUnchanged);
  }

  async delete(message: number): Promise<void> {
    await this.call("deleteMessage", { chat_id: this.#chat, message_id: message });
  }

  async typing(thread: number): Promise<void> {
    await this.call("sendChatAction", { chat_id: this.#chat, ...threadParam(thread), action: "typing" });
  }

  async createTopic(name: string): Promise<number> {
    const topic = await this.call<{ message_thread_id: number }>("createForumTopic", { chat_id: this.#chat, name });
    return topic.message_thread_id;
  }

  /** 删除话题和里面的消息。私聊话题没有“关闭”，只能删除。 */
  async deleteTopic(thread: number): Promise<void> {
    await this.call("deleteForumTopic", { chat_id: this.#chat, message_thread_id: thread });
  }

  async renameTopic(thread: number, name: string): Promise<void> {
    await this.call("editForumTopic", { chat_id: this.#chat, message_thread_id: thread, name });
  }

  async download(fileId: string): Promise<Buffer> {
    const { file_path } = await this.call<{ file_path: string }>("getFile", { file_id: fileId });
    const response = await fetch(`${this.#base}/file/bot${this.#token}/${file_path}`, {
      signal: AbortSignal.timeout(60_000),
    }).catch(() => undefined);
    if (!response?.ok) throw new TelegramError("download", response?.status ?? 0, "文件下载失败");
    return Buffer.from(await response.arrayBuffer());
  }

  /** 长轮询接收消息，断网时持续重试。 */
  async *updates(signal: AbortSignal): AsyncGenerator<Update> {
    let offset = 0;
    while (!signal.aborted) {
      try {
        const batch = await this.call<Update[]>(
          "getUpdates",
          { offset, timeout: POLL_SECONDS, allowed_updates: ["message", "callback_query"] },
          AbortSignal.any([signal, AbortSignal.timeout((POLL_SECONDS + 10) * 1000)]),
        );
        for (const update of batch) {
          offset = update.update_id + 1;
          yield update;
        }
      } catch (error) {
        if (signal.aborted) return;
        const code = error instanceof TelegramError ? error.code : 0;
        if (code === 401 || code === 409) throw error; // token 失效，或另一个程序正在用同一个 bot
        console.error(String(error));
        await sleep(3000);
      }
    }
  }
}

export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** 按长度切分，优先在换行处断开。 */
export function split(text: string, limit: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const newline = rest.lastIndexOf("\n", limit);
    const end = newline > limit / 2 ? newline : limit;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end).replace(/^\n/, "");
  }
  parts.push(rest);
  return parts;
}

function rich(content: Content): Content {
  if ("html" in content) return content;
  // 模型输出可能夹带外部内容：图片会让 Telegram 主动访问外链，tg-button 能伪造按钮，都降级为普通文字
  return { markdown: content.markdown.replace(/!\[/g, "[").replace(/<(?=\/?tg-button)/gi, "&lt;") };
}

function threadParam(thread: number): object {
  return thread ? { message_thread_id: thread } : {};
}

function keyboard(buttons?: Button[][]): object {
  if (!buttons?.length) return {};
  const rows = buttons.map((row) =>
    row.map((button) => ("url" in button ? button : { text: button.text, callback_data: button.data })),
  );
  return { reply_markup: { inline_keyboard: rows } };
}

function ignoreUnchanged(error: unknown): void {
  if (!(error instanceof TelegramError) || !error.message.includes("message is not modified")) throw error;
}
