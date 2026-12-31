import { readJson, writeJson } from "./config.ts";

/** 话题绑定的项目和 Pi 会话 */
export interface Binding {
  project: string;
  sessionId: string;
  /** 旁会话来自哪个话题 */
  parent?: number;
}

export interface AppRecord {
  /** 用户批准过的源码哈希 */
  approved: string;
  /** 小应用自己保存的数据 */
  state?: unknown;
}

interface Data {
  threads: Record<string, Binding>;
  apps: Record<string, AppRecord>;
}

/** 重启后仍需保留的数据，每次修改立即落盘。 */
export class State {
  readonly #path: string;
  readonly #data: Data;

  constructor(path: string) {
    this.#path = path;
    this.#data = readJson<Data>(path) ?? { threads: {}, apps: {} };
  }

  binding(thread: number): Binding | undefined {
    return this.#data.threads[thread];
  }

  bind(thread: number, binding: Binding | undefined): void {
    if (binding) this.#data.threads[thread] = binding;
    else delete this.#data.threads[thread];
    writeJson(this.#path, this.#data);
  }

  app(path: string): AppRecord | undefined {
    return this.#data.apps[path];
  }

  saveApp(path: string, record: AppRecord): void {
    this.#data.apps[path] = record;
    writeJson(this.#path, this.#data);
  }
}
