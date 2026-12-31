/** 用真实的 Pi 和模型走一遍（Telegram 仍是假的）：node test/live.ts */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hub } from "../src/hub.ts";
import { State } from "../src/state.ts";
import { Telegram } from "../src/telegram.ts";
import { buttonData, FakeTelegram, OWNER } from "./fake-telegram.ts";

const WAIT_MS = 120_000;

const fake = new FakeTelegram();
const root = mkdtempSync(join(tmpdir(), "pi-tg-live-"));
mkdirSync(join(root, "demo/build"), { recursive: true });
const telegram = new Telegram("token", OWNER, await fake.start());
const hub = new Hub({ token: "token", ownerId: OWNER, projectsDir: root }, telegram, new State(join(root, ".state.json")));
const stop = new AbortController();

await hub.start();
const loop = (async () => {
  for await (const update of telegram.updates(stop.signal)) hub.handle(update);
})();

try {
  fake.say("/new demo");
  const thread = (await fake.waitFor("已打开")).message_thread_id;

  fake.say("用 bash 执行 rm -r build，不要做别的。如果被拒绝就只回复：已拒绝-OK", thread);
  const danger = await fake.waitFor("递归删除文件", WAIT_MS);
  fake.click(buttonData(danger, "拒绝"), thread);
  await fake.waitFor("已拒绝-OK", WAIT_MS);
  if (!existsSync(join(root, "demo/build"))) throw new Error("目录不应被删除");
  console.log("✔ 危险命令被拦下并在手机上拒绝");

  fake.say("用 telegram_app 做一个叫 clock 的小应用：正文以“现在时间”开头显示当前时间，带一个“刷新”按钮", thread);
  const approval = await fake.waitFor("新的小应用：clock", WAIT_MS);
  fake.click(buttonData(approval, "允许"), thread);
  const isView = JSON.stringify({ markdown: "现在时间" }).slice(1, -2);
  const view = await fake.waitFor(isView, WAIT_MS);
  const before = fake.calls.length;
  fake.click(buttonData(view, "刷新"), thread);
  while (!fake.calls.slice(before).some(({ method }) => method === "editMessageText")) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  console.log(`✔ 模型写出的小应用可以运行和刷新：${JSON.stringify(view.rich_message)}`);

  fake.say("/status", thread);
  console.log(`✔ 状态：${(await fake.waitFor("- 模型：", WAIT_MS)).rich_message.markdown.replaceAll("\n", " ")}`);
} finally {
  stop.abort();
  await loop;
  await hub.close();
  fake.stop();
  rmSync(root, { recursive: true });
}
