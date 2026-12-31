/** 首次配置：填 token，再用一次性链接确认主人身份。 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { CONFIG_PATH, writeJson } from "./config.ts";
import { Telegram } from "./telegram.ts";

const token = (await prompt("粘贴 @BotFather 给的 token（不会显示）：", true)).trim();
const telegram = new Telegram(token, 0);
const { username } = await telegram.call<{ username: string }>("getMe");
console.log(`token 有效，已连接 @${username}`);

const defaultDir = join(homedir(), "work");
const projectsDir = resolve((await prompt(`项目目录 [${defaultDir}]：`)).trim() || defaultDir);
if (!existsSync(projectsDir)) throw new Error(`目录不存在：${projectsDir}`);

const code = randomBytes(8).toString("hex");
console.log(`\n用手机打开下面的链接并点“开始”，确认你是主人：\nhttps://t.me/${username}?start=${code}\n`);
const ownerId = await waitForOwner();

writeJson(CONFIG_PATH, { token, ownerId, projectsDir });
console.log(`配置已保存到 ${CONFIG_PATH}\n运行 npm start 启动，或 npm run service install 设为开机自启`);

async function waitForOwner(): Promise<number> {
  for await (const { message } of telegram.updates(new AbortController().signal)) {
    if (message?.text === `/start ${code}` && message.chat.type === "private" && message.from) return message.from.id;
  }
  throw new Error("没有等到确认");
}

async function prompt(question: string, hidden = false): Promise<string> {
  if (hidden) process.stdout.write(question);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const input = createInterface({ input: process.stdin, output: hidden ? silent : process.stdout, terminal: true });
  const answer = await input.question(hidden ? "" : question); // readline 会清掉当前行，提示必须交给它显示
  input.close();
  if (hidden) process.stdout.write("\n");
  return answer;
}
