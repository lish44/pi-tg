import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface Config {
  token: string;
  /** 唯一能使用 bot 的 Telegram 用户 ID */
  ownerId: number;
  /** 每个子目录是一个项目 */
  projectsDir: string;
}

const HOME = process.env.PI_TG_HOME ?? join(homedir(), ".config", "pi-tg");
export const CONFIG_PATH = join(HOME, "config.json");
export const STATE_PATH = join(HOME, "state.json");

export function loadConfig(): Config {
  const config = readJson<Config>(CONFIG_PATH);
  if (!config) throw new Error(`找不到 ${CONFIG_PATH}，请先运行 npm run setup`);
  if (!config.token || !Number.isSafeInteger(config.ownerId) || !config.projectsDir) {
    throw new Error(`${CONFIG_PATH} 不完整，请重新运行 npm run setup`);
  }
  return config;
}

export function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** 先写临时文件再改名，避免中途断电留下半个文件；仅本人可读。 */
export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}
