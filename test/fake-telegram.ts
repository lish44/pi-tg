import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { Update } from "../src/telegram.ts";

export const OWNER = 42;

interface Call {
  method: string;
  params: any;
}

/** 本地假 Bot API：记录所有调用，并能模拟用户发消息、点按钮。 */
export class FakeTelegram {
  readonly calls: Call[] = [];
  /** 让某个方法返回错误 */
  readonly failures = new Map<string, { status: number; description: string }>();
  readonly #server: Server;
  #updates: Update[] = [];
  #nextId = 100;

  constructor() {
    this.#server = createServer(async (request, response) => {
      if (request.url?.startsWith("/file/")) {
        response.end(request.url.split("/").at(-1));
        return;
      }
      const method = request.url?.split("/").at(-1) ?? "";
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const type = request.headers["content-type"] ?? "";
      const params = type.startsWith("multipart/")
        ? await readForm(Buffer.concat(chunks), type)
        : JSON.parse(Buffer.concat(chunks).toString() || "{}");
      if (method === "getUpdates") {
        // 和真实服务一致：带上更大的 offset 再来取，才算确认收到
        this.#updates = this.#updates.filter(({ update_id }) => update_id >= params.offset);
        for (let i = 0; i < 20 && !this.#updates.length; i++) await sleep(5);
        response.end(JSON.stringify({ ok: true, result: this.#updates }));
        return;
      }
      this.calls.push({ method, params });
      const failure = this.failures.get(method);
      if (failure) {
        response.statusCode = failure.status;
        response.end(JSON.stringify({ ok: false, description: failure.description }));
        return;
      }
      const result = method === "getFile" ? { file_path: params.file_id } : this.#result(method);
      response.end(JSON.stringify({ ok: true, result }));
    });
  }

  async start(): Promise<string> {
    this.#server.listen(0, "127.0.0.1");
    await once(this.#server, "listening");
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  stop(): void {
    this.#server.close();
    this.#server.closeAllConnections();
  }

  say(text: string, thread = 0, from = OWNER): void {
    this.#push({ message: this.#message(thread, from, text) });
  }

  /** 发语音；下载到的文件内容就是 fileId 本身。 */
  voice(fileId: string, thread = 0, from = OWNER): void {
    const { text: _, ...message } = this.#message(thread, from, "");
    this.#push({ message: { ...message, voice: { file_id: fileId } } });
  }

  click(data: string, thread = 0, from = OWNER): void {
    const message = this.#message(thread, OWNER, "");
    this.#push({ callback_query: { id: "q", from: { id: from }, message, data } });
  }

  /** 等到出现包含指定文字的发送或编辑，返回其参数。 */
  async waitFor(text: string, timeoutMs = 5_000): Promise<Call["params"]> {
    for (let waited = 0; waited < timeoutMs; waited += 10) {
      const call = this.calls.find(({ params }) => JSON.stringify(params).includes(text));
      if (call) return call.params;
      await sleep(10);
    }
    throw new Error(`没有等到「${text}」，已有调用：\n${this.calls.map((c) => JSON.stringify(c)).join("\n")}`);
  }

  #push(update: Omit<Update, "update_id">): void {
    this.#updates.push({ update_id: this.#nextId++, ...update });
  }

  #message(thread: number, from: number, text: string) {
    return {
      message_id: this.#nextId++,
      chat: { id: from, type: "private" },
      from: { id: from },
      text,
      ...(thread ? { message_thread_id: thread } : {}),
    };
  }

  #result(method: string): unknown {
    if (method === "getMe") return { username: "demo_bot", has_topics_enabled: true };
    if (method === "createForumTopic") return { message_thread_id: this.#nextId++ };
    if (method.startsWith("send") && method !== "sendChatAction") return { message_id: this.#nextId++ };
    return true;
  }
}

/** 解析上传表单，文件换成“文件名:内容”。 */
async function readForm(body: Buffer, type: string): Promise<Record<string, string>> {
  const form = await new Response(new Uint8Array(body), { headers: { "content-type": type } }).formData();
  const params: Record<string, string> = {};
  for (const [name, value] of form) params[name] = typeof value === "string" ? value : `${value.name}:${await value.text()}`;
  return params;
}

/** 找到指定文字的按钮，返回其回传数据。 */
export function buttonData(params: Call["params"], label: string): string {
  const buttons = (params.reply_markup?.inline_keyboard ?? []).flat() as { text: string; callback_data: string }[];
  const button = buttons.find(({ text }) => text.includes(label));
  if (!button) throw new Error(`没有「${label}」按钮：${JSON.stringify(params)}`);
  return button.callback_data;
}
