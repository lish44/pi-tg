import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { Apps } from "./apps.ts";
import { commands } from "./commands.ts";
import type { Config } from "./config.ts";
import { Dialogs } from "./dialogs.ts";
import { Instance } from "./instance.ts";
import { buildMenu, type MenuItem } from "./menu.ts";
import type { PiCommand } from "./pi.ts";
import type { Binding, State } from "./state.ts";
import type { CallbackQuery, Message, Telegram, Update } from "./telegram.ts";
import { transcribe, type Transcribe } from "./voice.ts";

const COMMAND = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/;
const MAX_CHOICES = 50;
const TOPIC_NAME_LENGTH = 30;
const SUMMARY_PROMPT =
  "总结这个旁会话的结论，准备带回原话题。只写分出来之后聊的内容：结论、关键依据、改过的文件和待办。不要调用工具，直接输出总结。";
const BACK_HINT = "（下面是旁会话带回的结论，供参考。不要因此开始新任务，也不要中断正在做的事；没有在做的事就只回一句“收到”。）";

/** 把 Telegram 的消息和按钮分发到对应话题的 Pi、弹窗、小应用或命令。 */
export class Hub {
  readonly telegram: Telegram;
  readonly dialogs: Dialogs;
  readonly apps: Apps;
  readonly #config: Config;
  readonly #state: State;
  readonly #piCommand: string;
  readonly #transcribe: Transcribe;
  readonly #instances = new Map<number, Instance>();
  readonly #choosing = new Map<number, Promise<Instance | undefined>>();
  #topics = false;
  #username = "";

  constructor(config: Config, telegram: Telegram, state: State, piCommand = "pi", listen = transcribe) {
    this.telegram = telegram;
    this.dialogs = new Dialogs(telegram);
    this.apps = new Apps(telegram, this.dialogs, state);
    this.#config = config;
    this.#state = state;
    this.#piCommand = piCommand;
    this.#transcribe = listen;
  }

  async start(): Promise<void> {
    await this.telegram.call("setMyCommands", { commands: ownMenu() });
    await this.telegram
      .call("setMySettings", { has_topics_enabled: true, allows_users_to_create_topics: true })
      .catch(console.error);
    const me = await this.telegram.call<{ username: string; has_topics_enabled?: boolean }>("getMe");
    this.#username = me.username;
    this.#topics = me.has_topics_enabled ?? false;
    if (!this.#topics) console.error("话题模式没有开启：同一时间只能打开一个项目。可在 @BotFather 里手动打开");
  }

  async close(): Promise<void> {
    await Promise.all([...this.#instances.values()].map((instance) => instance.close()));
  }

  /** 只处理主人私聊里的更新，其他一律忽略。不等待完成，话题之间互不阻塞。 */
  handle({ message, callback_query: click }: Update): void {
    const source = message ?? click?.message;
    const sender = message?.from ?? click?.from;
    if (!source || sender?.id !== this.#config.ownerId || source.chat.id !== this.#config.ownerId) return;
    const thread = source.message_thread_id ?? 0;
    this.#report(thread, click ? this.#click(thread, click, source.message_id) : this.#message(thread, source));
  }

  async say(thread: number, markdown: string): Promise<void> {
    await this.telegram.send(thread, { markdown });
  }

  binding(thread: number): Binding | undefined {
    return this.#state.binding(thread);
  }

  path(project: string): string {
    return join(this.#config.projectsDir, project);
  }

  /** 话题当前的 Pi；没有打开项目时报错。 */
  opened(thread: number): Instance {
    const instance = this.instance(thread);
    if (!instance) throw new Error("这个话题还没有打开项目，先用 /new");
    return instance;
  }

  instance(thread: number, forkFrom?: string): Instance | undefined {
    const binding = this.binding(thread);
    if (!binding) return undefined;
    let instance = this.#instances.get(thread);
    if (!instance) {
      const cwd = this.path(binding.project);
      instance = new Instance({
        telegram: this.telegram,
        dialogs: this.dialogs,
        thread,
        cwd,
        sessionId: binding.sessionId,
        piCommand: this.#piCommand,
        forkFrom,
        onApp: (name) => this.#report(thread, this.apps.open(thread, cwd, name)),
        onSession: (sessionId) => this.#state.bind(thread, { ...binding, sessionId }),
        onCommands: (list) => void this.#showMenu(list).catch(console.error),
      });
      this.#instances.set(thread, instance);
    }
    return instance;
  }

  /** 让话题使用某个项目和一个全新会话；project 为空则解除绑定。 */
  async bind(thread: number, project: string | undefined, parent?: number): Promise<void> {
    const previous = this.#instances.get(thread);
    this.#instances.delete(thread);
    this.#state.bind(thread, project ? { project, sessionId: randomUUID(), parent } : undefined);
    await previous?.close();
  }

  /** 打开项目：空话题直接使用，否则新建话题；没有话题功能时切换当前对话。 */
  async open(thread: number, project: string): Promise<void> {
    if (!(await this.#ensureProject(thread, project))) return;
    const reuse = !this.#topics || (thread !== 0 && !this.binding(thread));
    const target = reuse ? thread : await this.telegram.createTopic(project);
    await this.bind(target, project);
    await this.say(target, `已打开 **${project}**，直接发消息就行。`);
  }

  /** 旁会话：新建话题，复制当前会话的上下文，之后两边互不影响。 */
  async fork(thread: number, question: string): Promise<void> {
    this.opened(thread);
    const { project, sessionId } = this.binding(thread)!;
    if (!this.#topics) throw new Error("旁会话需要先在 @BotFather 里开启话题模式");
    const title = [...question.replace(/\s+/g, " ")].slice(0, TOPIC_NAME_LENGTH).join("");
    const target = await this.telegram.createTopic(`💬 ${title || project}`);
    await this.bind(target, project, thread);
    const aside = this.instance(target, sessionId)!;
    try {
      await aside.request<"get_state">({ type: "get_state" }); // 等分叉完成
    } catch (error) {
      await this.bind(target, undefined);
      throw error;
    }
    await this.#link(thread, "已新开旁会话，回答在新话题里。", "💬 打开旁会话", target);
    if (question) await aside.prompt(question);
    else await this.say(target, "旁会话已就绪，带着原话题的上下文，直接发消息就行。");
  }

  /** 总结旁会话，把结论交给原话题的 Pi。 */
  async back(thread: number): Promise<void> {
    const aside = this.opened(thread);
    const parent = this.binding(thread)?.parent;
    if (parent === undefined) throw new Error("这里不是旁会话，先在项目话题里用 /btw 新开一个");
    if (!this.binding(parent)) throw new Error("原话题已经关闭，带不回去了");
    if (aside.untouched) throw new Error("旁会话里还没有内容");
    const summary = await aside.ask(SUMMARY_PROMPT);
    // 总结期间原话题可能被关闭或重置，所以现在才取
    const target = this.opened(parent);
    await this.say(parent, `↩️ **旁会话的结论**\n\n${summary}`);
    await target.prompt(`${BACK_HINT}\n\n${summary}`);
    await this.#link(thread, "已带回原话题。这里可以接着聊，不用了就 /close。", "↩️ 回到原话题", parent);
  }

  /** 关闭项目。旁会话连话题一起删除，其他话题保留聊天记录。 */
  async shut(thread: number): Promise<void> {
    const { cwd } = this.opened(thread);
    const { sessionId, parent } = this.binding(thread)!;
    const resume = `在电脑上接着聊：\n\n\`\`\`sh\ncd '${cwd}' && pi --session ${sessionId}\n\`\`\``;
    await this.bind(thread, undefined);
    if (parent === undefined) return this.say(thread, `已关闭。${resume}`);
    try {
      await this.telegram.deleteTopic(thread);
    } catch (error) {
      console.error(error);
      return this.say(thread, `已关闭，但话题没删掉，可以手动删除。${resume}`);
    }
    if (this.binding(parent)) await this.say(parent, `旁会话已关闭，话题已删除。${resume}`);
  }

  /** 机器人不能替用户切换话题，只能给一个跳转按钮。 */
  async #link(thread: number, markdown: string, text: string, target: number): Promise<void> {
    const url = `https://t.me/${this.#username}/${target}`;
    await this.telegram.send(thread, { markdown }, target ? [[{ text, url }]] : undefined);
  }

  async chooseProject(thread: number): Promise<string | undefined> {
    const projects = readdirSync(this.#config.projectsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .slice(0, MAX_CHOICES);
    if (!projects.length) throw new Error("还没有项目，用 /new 名字 新建一个");
    const choice = await this.dialogs.ask(thread, { title: "打开哪个项目？", options: projects });
    return choice === undefined ? undefined : projects[choice];
  }

  async #ensureProject(thread: number, project: string): Promise<boolean> {
    if (basename(project) !== project || project.startsWith(".")) throw new Error("项目名不能包含路径");
    if (existsSync(this.path(project))) return true;
    const title = `没有 ${project} 这个项目，要新建吗？`;
    if ((await this.dialogs.ask(thread, { title, options: ["新建", "取消"] })) !== 0) return false;
    mkdirSync(this.path(project));
    return true;
  }

  async #message(thread: number, message: Message): Promise<void> {
    if (message.document) throw new Error("暂时只支持文字、图片和语音");
    const text = message.voice ? await this.#listen(thread, message.voice.file_id) : (message.text ?? message.caption ?? "");
    if (!text && !message.photo) return; // 新建话题之类的系统消息

    const [, name = "", args = ""] = COMMAND.exec(text) ?? [];
    const command = commands.get(name);
    if (command) return command.run({ hub: this, thread, args: args.trim() });
    if (text && this.dialogs.answerText(thread, text)) return;

    const instance = this.instance(thread) ?? (await this.#chooseFor(thread));
    if (!instance) return;
    const photo = message.photo?.at(-1); // 最后一张分辨率最高
    const data = photo && (await this.telegram.download(photo.file_id)).toString("base64");
    await instance.prompt(text || "看一下这张图片", data ? [{ type: "image", data, mimeType: "image/jpeg" }] : undefined);
  }

  /** 语音转文字，并回显结果，方便发现听错的地方。 */
  async #listen(thread: number, fileId: string): Promise<string> {
    await this.telegram.typing(thread).catch(console.error);
    const text = await this.#transcribe(await this.telegram.download(fileId));
    if (!text) throw new Error("没有听清，请再说一遍");
    await this.say(thread, `🎙️ ${text}`);
    return text;
  }

  /** 空话题收到消息时先选项目；期间的其他消息共用同一次选择。 */
  #chooseFor(thread: number): Promise<Instance | undefined> {
    const current = this.#choosing.get(thread);
    if (current) return current;
    const choosing = (async () => {
      const project = await this.chooseProject(thread);
      if (!project) return undefined;
      await this.bind(thread, project);
      if (thread) await this.telegram.renameTopic(thread, project).catch(console.error);
      return this.instance(thread);
    })().finally(() => this.#choosing.delete(thread));
    this.#choosing.set(thread, choosing);
    return choosing;
  }

  async #click(thread: number, { id, data = "" }: CallbackQuery, message: number): Promise<void> {
    const separator = data.indexOf(":");
    const kind = data.slice(0, separator);
    const payload = data.slice(separator + 1);
    const expired = kind === "ui" && !this.dialogs.click(payload);
    const answer = { callback_query_id: id, ...(expired ? { text: "这个按钮已经失效" } : {}) };
    await this.telegram.call("answerCallbackQuery", answer).catch(console.error);
    if (kind === "app") await this.apps.click(thread, this.opened(thread).cwd, payload, message);
  }

  /** 菜单按聊天设置，不分话题，所以显示的是最近启动的那个 Pi 的命令。 */
  async #showMenu(list: PiCommand[]): Promise<void> {
    const scope = { type: "chat", chat_id: this.#config.ownerId };
    await this.telegram.call("setMyCommands", { commands: buildMenu(ownMenu(), list), scope });
  }

  /** 任务失败时把原因发到话题里。 */
  #report(thread: number, task: Promise<void>): void {
    task
      .catch((error: unknown) => {
        console.error(error);
        return this.say(thread, `⚠️ ${error instanceof Error ? error.message : String(error)}`);
      })
      .catch(console.error);
  }
}

function ownMenu(): MenuItem[] {
  return [...commands].map(([command, { description }]) => ({ command, description }));
}
