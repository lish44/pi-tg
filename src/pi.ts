import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import type {
  JsonAgentSessionEvent,
  RpcCommand,
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  RpcResponse,
} from "@earendil-works/pi-coding-agent";

type Success<C extends RpcCommand["type"]> = Extract<RpcResponse, { command: C; success: true }>;
export type Data<C extends RpcCommand["type"]> = Success<C> extends { data: infer D } ? D : undefined;
/** Pi 列出的命令：扩展命令、提示词模板或技能 */
export type PiCommand = Data<"get_commands">["commands"][number];
type Output = JsonAgentSessionEvent | RpcExtensionUIRequest | RpcResponse;

interface Events {
  event: [JsonAgentSessionEvent];
  ui: [RpcExtensionUIRequest];
  /** 进程结束，附带最后的错误输出 */
  exit: [string];
}

interface Pending {
  resolve(data: unknown): void;
  reject(error: Error): void;
}

const STOP_TIMEOUT_MS = 5_000;
const STDERR_LIMIT = 1_000;

/** 一个 `pi --mode rpc` 子进程。官方 RpcClient 不能回复弹窗，所以自己封装。 */
export class PiProcess extends EventEmitter<Events> {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<string, Pending>();
  #nextId = 1;
  #stderr = "";

  constructor(command: string, args: string[], cwd: string) {
    super();
    this.#child = spawn(command, ["--mode", "rpc", ...args], { cwd });
    this.#child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-STDERR_LIMIT);
    });
    readRecords(this.#child.stdout, (record) => this.#receive(record as Output));
    this.#child.stdin.on("error", () => {}); // 进程已退出时写入会报错，由 close 统一处理
    this.#child.on("error", (error) => (this.#stderr = error.message));
    this.#child.on("close", () => this.#closed());
  }

  request<C extends RpcCommand["type"]>(command: Extract<RpcCommand, { type: C }>): Promise<Data<C>> {
    const id = String(this.#nextId++);
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as Pending["resolve"], reject });
      this.#write({ ...command, id });
    });
  }

  reply(response: RpcExtensionUIResponse): void {
    this.#write(response);
  }

  /** 关闭 stdin 让 Pi 正常收尾，超时再强制结束。 */
  async stop(): Promise<void> {
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
    const closed = new Promise<void>((resolve) => this.#child.once("close", () => resolve()));
    const timer = setTimeout(() => this.#child.kill("SIGKILL"), STOP_TIMEOUT_MS);
    this.#child.stdin.end();
    await closed;
    clearTimeout(timer);
  }

  #write(record: object): void {
    this.#child.stdin.write(`${JSON.stringify(record)}\n`);
  }

  #receive(output: Output): void {
    if (output.type === "extension_ui_request") {
      this.emit("ui", output);
    } else if (output.type !== "response") {
      this.emit("event", output);
    } else if (output.id) {
      const pending = this.#pending.get(output.id);
      this.#pending.delete(output.id);
      if (output.success) pending?.resolve("data" in output ? output.data : undefined);
      else pending?.reject(new Error(output.error));
    }
  }

  #closed(): void {
    const reason = this.#stderr.trim();
    for (const { reject } of this.#pending.values()) reject(new Error(`Pi 已退出：${reason}`));
    this.#pending.clear();
    this.emit("exit", reason);
  }
}

/** 每行一个 JSON。只按 LF 分行：readline 还会在 U+2028 等字符处断开，会破坏 JSON。 */
function readRecords(stream: NodeJS.ReadableStream, onRecord: (record: unknown) => void): void {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const record = parse(line);
      if (record) onRecord(record);
    }
  });
}

/** 某个 Pi 扩展误打的非 JSON 输出不能拖垮整个服务。 */
function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
