import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Hub } from "../src/hub.ts";
import { State } from "../src/state.ts";
import { Telegram } from "../src/telegram.ts";
import { buttonData, FakeTelegram, OWNER } from "./fake-telegram.ts";

const FAKE_PI = join(import.meta.dirname, "fake-pi.ts");

let fake: FakeTelegram;
let root: string;
let url: string;
let shutdown: () => Promise<void>;

beforeEach(async () => {
  fake = new FakeTelegram();
  url = await fake.start();
  root = mkdtempSync(join(tmpdir(), "pi-tg-"));
  for (const name of ["alpha", "beta"]) mkdirSync(join(root, name));
  shutdown = await launch();
});

afterEach(async () => {
  await shutdown();
  fake.stop();
  rmSync(root, { recursive: true });
});

async function launch(): Promise<() => Promise<void>> {
  const telegram = new Telegram("token", OWNER, url);
  const config = { token: "token", ownerId: OWNER, projectsDir: root };
  const hub = new Hub(config, telegram, new State(join(root, ".state.json")), FAKE_PI, async (audio) =>
    audio.toString() === "silence" ? "" : `听到${audio}`,
  );
  const stop = new AbortController();
  await hub.start();
  const loop = (async () => {
    for await (const update of telegram.updates(stop.signal)) hub.handle(update);
  })();
  return async () => {
    stop.abort();
    await loop;
    await hub.close();
  };
}

async function open(project: string): Promise<number> {
  fake.say(`/new ${project}`);
  return (await fake.waitFor(`已打开 **${project}**`)).message_thread_id;
}

function writeApp(source: string): void {
  mkdirSync(join(root, "alpha", ".pi-tg"), { recursive: true });
  writeFileSync(join(root, "alpha", ".pi-tg", "demo.ts"), source);
}

test("每个话题对应各自的项目，互不串线", async () => {
  const a = await open("alpha");
  const b = await open("beta");
  fake.say("hi", a);
  fake.say("yo", b);
  const first = await fake.waitFor(":hi");
  const second = await fake.waitFor(":yo");
  assert.equal(first.message_thread_id, a);
  assert.match(first.rich_message.markdown, /^alpha:/);
  assert.equal(second.message_thread_id, b);
  assert.match(second.rich_message.markdown, /^beta:/);
});

test("空话题先选项目，再把原消息交给 Pi", async () => {
  fake.say("hello", 7);
  fake.click(buttonData(await fake.waitFor("打开哪个项目"), "beta"), 7);
  const reply = await fake.waitFor(":hello");
  assert.match(reply.rich_message.markdown, /^beta:/);
  assert.equal(reply.message_thread_id, 7);
});

test("其他人的消息和点击一律忽略", async () => {
  const before = fake.calls.length;
  fake.say("/new alpha", 0, 666);
  fake.click("ui:x:0", 0, 666);
  await sleep(200);
  assert.equal(fake.calls.length, before);
});

test("语音转成文字，回显后交给 Pi", async () => {
  const thread = await open("alpha");
  fake.voice("abc", thread);
  const echo = await fake.waitFor("🎙️ 听到abc");
  assert.equal(echo.message_thread_id, thread);
  await fake.waitFor(":听到abc");
});

test("语音没有内容时提示重说", async () => {
  const thread = await open("alpha");
  fake.voice("silence", thread);
  await fake.waitFor("没有听清");
});

test("生成的图片自动发到话题里，先于文字回复", async () => {
  writeFileSync(join(root, "alpha", "cat.png"), "png");
  const thread = await open("alpha");
  fake.say("image", thread);
  await fake.waitFor("image 完成");
  const methods = fake.calls.map(({ method }) => method);
  const photo = fake.calls[methods.indexOf("sendPhoto")];
  assert.deepEqual(photo?.params, { chat_id: String(OWNER), message_thread_id: String(thread), photo: "cat.png:png" });
  assert.ok(methods.indexOf("sendPhoto") < methods.lastIndexOf("sendRichMessage"));
});

test("没有生成新图时不发，图片发送失败时告知保存位置", async () => {
  const thread = await open("alpha");
  fake.say("image-failed", thread);
  await fake.waitFor("image-failed 完成");
  assert.ok(!fake.calls.some(({ method }) => method === "sendPhoto"));
  writeFileSync(join(root, "alpha", "cat.png"), "png");
  for (const method of ["sendPhoto", "sendDocument"]) fake.failures.set(method, { status: 400, description: "too big" });
  fake.say("image", thread);
  await fake.waitFor("文件没有发出去");
});

test("按格式发送文件，原图和其他格式按普通文件发", async () => {
  const thread = await open("alpha");
  const cases = [
    ["a.PNG", "sendPhoto", "photo"],
    ["a.gif", "sendAnimation", "animation"],
    ["a.mp4", "sendVideo", "video"],
    ["a.mp3", "sendAudio", "audio"],
    ["a.zip", "sendDocument", "document"],
    ["b.png original", "sendDocument", "document"],
  ] as const;
  for (const [input, method, field] of cases) {
    const name = input.split(" ")[0]!;
    writeFileSync(join(root, "alpha", name), "data");
    fake.say(`send ${input}`, thread);
    await fake.waitFor(`send ${input} 完成`);
    const call = fake.calls.findLast((c) => c.method === method);
    assert.equal(call?.params[field], `${name}:data`);
    assert.equal(call?.params.caption, "说明");
    assert.equal(call?.params.message_thread_id, String(thread));
  }
});

test("发视频时带上显示的宽高和时长，竖拍的按转正后算", async () => {
  const thread = await open("alpha");
  const dir = join(root, "alpha");
  const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { cwd: dir });
  ffmpeg("-f", "lavfi", "-i", "color=size=180x320:duration=2", "-pix_fmt", "yuv420p", "tall.mp4");
  ffmpeg("-f", "lavfi", "-i", "color=size=320x180:duration=2", "-pix_fmt", "yuv420p", "wide.mp4");
  ffmpeg("-display_rotation", "90", "-i", "wide.mp4", "-c", "copy", "phone.mp4");
  for (const [name, width, height] of [["tall.mp4", "180", "320"], ["wide.mp4", "320", "180"], ["phone.mp4", "180", "320"]]) {
    fake.say(`send ${name}`, thread);
    await fake.waitFor(`send ${name} 完成`);
    const params = fake.calls.findLast(({ method }) => method === "sendVideo")?.params;
    assert.deepEqual([params?.width, params?.height, params?.duration], [width, height, "2"]);
  }
});

test("图片不能当照片发时，改按文件发", async () => {
  writeFileSync(join(root, "alpha", "long.png"), "data");
  fake.failures.set("sendPhoto", { status: 400, description: "PHOTO_INVALID_DIMENSIONS" });
  const thread = await open("alpha");
  fake.say("send long.png", thread);
  await fake.waitFor("send long.png 完成");
  assert.equal(fake.calls.find(({ method }) => method === "sendDocument")?.params.document, "long.png:data");
});

test("/btw 新开话题，从当前会话分叉，原话题不受影响", async () => {
  const thread = await open("alpha");
  fake.say("one", thread);
  const parent = (await fake.waitFor(":one")).rich_message.markdown.split(":")[1];
  fake.say("/btw 为什么", thread);
  const answer = await fake.waitFor(`分叉自${parent}`);
  const aside = answer.message_thread_id;
  assert.notEqual(aside, thread);
  assert.match(answer.rich_message.markdown, /旁会话[\s\S]*为什么/);
  assert.notEqual(answer.rich_message.markdown.split(":")[1], parent);
  assert.ok(fake.calls.some(({ method, params }) => method === "createForumTopic" && params.name === "💬 为什么"));

  fake.say("two", aside);
  assert.equal((await fake.waitFor(":two")).message_thread_id, aside); // 说明只加在第一条消息前
  fake.say("crash", aside);
  await fake.waitFor("意外退出");
  fake.say("three", aside);
  assert.doesNotMatch((await fake.waitFor(":three")).rich_message.markdown, /分叉自/);
  fake.say("four", thread);
  assert.equal((await fake.waitFor(":four")).rich_message.markdown, `alpha:${parent}:four`);
});

test("/back 把旁会话的总结交给原话题的 Pi，重启后仍然有效", async () => {
  const thread = await open("alpha");
  fake.say("one", thread);
  const parent = (await fake.waitFor(":one")).rich_message.markdown.split(":")[1];
  fake.say("/btw", thread);
  const aside = (await fake.waitFor("旁会话已就绪")).message_thread_id;
  fake.say("/back", aside);
  await fake.waitFor("还没有内容");
  fake.say("why", aside);
  await fake.waitFor("why");

  await shutdown();
  shutdown = await launch();
  fake.say("/back", aside);
  const done = await fake.waitFor("已带回原话题");
  assert.deepEqual(done.reply_markup.inline_keyboard, [[{ text: "↩️ 回到原话题", url: `https://t.me/demo_bot/${thread}` }]]);
  const received = await fake.waitFor(`alpha:${parent}:（下面是旁会话带回的结论`);
  assert.equal(received.message_thread_id, thread);
  assert.match(received.rich_message.markdown, /总结这个旁会话的结论/);
  assert.equal((await fake.waitFor("↩️")).message_thread_id, thread);
});

test("/back 在普通话题或原话题已关闭时给出提示", async () => {
  const thread = await open("alpha");
  fake.say("/back", thread);
  await fake.waitFor("这里不是旁会话");
  fake.say("/btw why", thread);
  const aside = (await fake.waitFor("分叉自")).message_thread_id;
  fake.say("/close", thread);
  await fake.waitFor("已关闭");
  fake.say("/back", aside);
  await fake.waitFor("原话题已经关闭");
});

test("/close 旁会话时删除话题，并在原话题留下恢复命令", async () => {
  const thread = await open("alpha");
  fake.say("/btw why", thread);
  const aside = (await fake.waitFor("分叉自")).message_thread_id;
  const opened = await fake.waitFor("已新开旁会话");
  assert.equal(opened.reply_markup.inline_keyboard[0][0].url, `https://t.me/demo_bot/${aside}`);
  fake.say("/close", aside);
  const closed = await fake.waitFor("旁会话已关闭");
  assert.equal(closed.message_thread_id, thread);
  assert.match(closed.rich_message.markdown, /pi --session /);
  const deleted = fake.calls.filter(({ method }) => method === "deleteForumTopic");
  assert.deepEqual(deleted.map(({ params }) => params.message_thread_id), [aside]);
});

test("旁会话的话题删除失败时说明情况；普通话题不删除", async () => {
  const thread = await open("alpha");
  fake.say("/btw why", thread);
  const aside = (await fake.waitFor("分叉自")).message_thread_id;
  fake.failures.set("deleteForumTopic", { status: 400, description: "nope" });
  fake.say("/close", aside);
  assert.equal((await fake.waitFor("话题没删掉")).message_thread_id, aside);
  const before = fake.calls.filter(({ method }) => method === "deleteForumTopic").length;
  fake.say("/close", thread);
  await fake.waitFor("已关闭。在电脑上");
  assert.equal(fake.calls.filter(({ method }) => method === "deleteForumTopic").length, before);
});

test("没有打开项目时 /btw 给出提示，不新建话题", async () => {
  fake.say("/btw 为什么", 7);
  await fake.waitFor("还没有打开项目");
  assert.ok(!fake.calls.some(({ method }) => method === "createForumTopic"));
});

test("危险命令在手机上确认，正文原样转义", async () => {
  const thread = await open("alpha");
  fake.say("danger", thread);
  const question = await fake.waitFor("rm -rf");
  assert.match(question.rich_message.html, /rm -rf &lt;build&gt;/);
  fake.click(buttonData(question, "拒绝"), thread);
  await fake.waitFor("回答=false");
});

test("/stop 会取消等待中的确认", async () => {
  const thread = await open("alpha");
  fake.say("danger", thread);
  await fake.waitFor("rm -rf");
  fake.say("/stop", thread);
  await fake.waitFor("回答=取消");
});

test("输入框用下一条消息回答", async () => {
  const thread = await open("alpha");
  fake.say("input", thread);
  await fake.waitFor("版本号");
  fake.say("1.2.3", thread);
  await fake.waitFor("回答=1.2.3");
});

test("Pi 崩溃后提示，下一条消息自动重启并接着原会话", async () => {
  const thread = await open("alpha");
  fake.say("one", thread);
  const first = (await fake.waitFor(":one")).rich_message.markdown;
  fake.say("crash", thread);
  await fake.waitFor("意外退出");
  fake.say("two", thread);
  const second = (await fake.waitFor(":two")).rich_message.markdown;
  assert.equal(second.replace(":two", ""), first.replace(":one", ""));
});

test("服务重启后话题仍接着原会话，/reset 换新会话", async () => {
  const thread = await open("alpha");
  fake.say("one", thread);
  const first = (await fake.waitFor(":one")).rich_message.markdown.replace(":one", "");
  await shutdown();
  shutdown = await launch();
  fake.say("two", thread);
  assert.equal((await fake.waitFor(":two")).rich_message.markdown.replace(":two", ""), first);
  fake.say("/reset", thread);
  await fake.waitFor("已开始新会话");
  fake.say("three", thread);
  assert.notEqual((await fake.waitFor(":three")).rich_message.markdown.replace(":three", ""), first);
});

test("Pi 自己换会话后，崩溃和服务重启都接着新会话", async () => {
  const thread = await open("alpha");
  fake.say("/handoff", thread);
  await fake.waitFor("handed-off:/handoff");
  await sleep(200);
  fake.say("crash", thread);
  await fake.waitFor("意外退出");
  fake.say("two", thread);
  await fake.waitFor("handed-off:two");
  await shutdown();
  shutdown = await launch();
  fake.say("three", thread);
  await fake.waitFor("handed-off:three");
});

test("小应用批准后才运行，按钮更新界面并保存数据", async () => {
  writeApp(`export default ({ action, state = 0 }: { action?: string; state?: number }) => {
    const count = action === "add" ? state + 1 : state;
    return { text: "计数 " + count, buttons: [[{ text: "加一", action: "add" }]], state: count };
  }`);
  const thread = await open("alpha");
  fake.say("app", thread);
  const question = await fake.waitFor("新的小应用");
  assert.ok(!fake.calls.some(({ params }) => JSON.stringify(params).includes("计数 0\"")));
  fake.click(buttonData(question, "允许"), thread);
  const view = await fake.waitFor('"计数 0"');
  fake.click(buttonData(view, "加一"), thread);
  await fake.waitFor('"计数 1"');
  fake.click(buttonData(view, "加一"), thread);
  await fake.waitFor('"计数 2"');
});

test("小应用源码变了要重新批准，拒绝就不运行", async () => {
  writeApp(`export default () => ({ text: "版本一" })`);
  const thread = await open("alpha");
  fake.say("/apps demo", thread);
  fake.click(buttonData(await fake.waitFor("新的小应用"), "允许"), thread);
  await fake.waitFor('"版本一"');
  writeApp(`export default () => ({ text: "版本二" })`);
  fake.say("/apps demo", thread);
  fake.click(buttonData(await fake.waitFor("小应用有改动"), "拒绝"), thread);
  await fake.waitFor("→ ❌ 拒绝");
  await sleep(200);
  assert.ok(!fake.calls.some(({ params }) => params.rich_message?.markdown === "版本二"));
});

test("小应用不能导入没批准过的本地文件", async () => {
  writeApp(`import "./hidden.ts"; export default () => ({ text: "不该出现" })`);
  writeFileSync(join(root, "alpha", ".pi-tg", "hidden.ts"), "");
  const thread = await open("alpha");
  fake.say("/apps demo", thread);
  fake.click(buttonData(await fake.waitFor("新的小应用"), "允许"), thread);
  const error = await fake.waitFor("⚠️");
  assert.match(error.rich_message.markdown, /hidden/);
});

test("Markdown 被拒绝时退回纯文本", async () => {
  const thread = await open("alpha");
  fake.failures.set("sendRichMessage", { status: 400, description: "can't parse" });
  fake.say("plain", thread);
  const reply = await fake.waitFor(":plain");
  await fake.waitFor('"text":"alpha:');
  assert.equal(reply.message_thread_id, thread);
});

test("Pi 的命令进入菜单，点菜单里的名字能还原", async () => {
  const thread = await open("alpha");
  fake.say("hi", thread);
  const menu = await fake.waitFor("测试技能");
  assert.deepEqual(menu.scope, { type: "chat", chat_id: OWNER });
  assert.equal(menu.commands[0].command, "new");
  assert.equal(menu.commands.at(-1).command, "skill_my_tool");
  assert.ok(!menu.commands.some(({ command }: { command: string }) => command === "btw_new"));
  fake.say("/skill_my_tool 参数", thread);
  await fake.waitFor("/skill:my-tool 参数");
});

test("/model 用按钮切换模型", async () => {
  const thread = await open("alpha");
  fake.say("/model", thread);
  fake.click(buttonData(await fake.waitFor("用哪个模型"), "large"), thread);
  await fake.waitFor("模型=large");
});

test("项目名不能跳出项目目录", async () => {
  fake.say("/new ../etc");
  await fake.waitFor("不能包含路径");
});

test("项目目录被删除时给出提示，服务不崩溃", async () => {
  const thread = await open("alpha");
  rmSync(join(root, "alpha"), { recursive: true });
  fake.say("hi", thread);
  await fake.waitFor("⚠️");
  await open("beta");
});
