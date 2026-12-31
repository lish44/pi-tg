import type { Hub } from "./hub.ts";

interface Context {
  hub: Hub;
  thread: number;
  args: string;
}

interface Command {
  description: string;
  run(context: Context): Promise<void>;
}

const MAX_MODELS = 50;

/** 新增命令只需在这里加一项，会自动出现在 Telegram 的命令菜单里。其他斜杠命令原样交给 Pi。 */
export const commands = new Map<string, Command>([
  [
    "new",
    {
      description: "打开项目，可加名字：/new demo",
      async run({ hub, thread, args }) {
        const project = args || (await hub.chooseProject(thread));
        if (project) await hub.open(thread, project);
      },
    },
  ],
  [
    "btw",
    {
      description: "新开旁会话，带上当前上下文：/btw 问题",
      run: ({ hub, thread, args }) => hub.fork(thread, args),
    },
  ],
  [
    "back",
    {
      description: "把旁会话的结论带回原话题",
      run: ({ hub, thread }) => hub.back(thread),
    },
  ],
  [
    "apps",
    {
      description: "打开小应用",
      async run({ hub, thread, args }) {
        const { cwd } = hub.opened(thread);
        const names = hub.apps.list(cwd);
        if (!names.length) return hub.say(thread, "这个项目还没有小应用。告诉 Pi 你想要什么按钮，它会写好。");
        const choice = args ? names.indexOf(args) : await hub.dialogs.ask(thread, { title: "打开哪个？", options: names });
        const name = names[choice ?? -1];
        if (name) await hub.apps.open(thread, cwd, name);
        else if (args) await hub.say(thread, `没有叫 ${args} 的小应用`);
      },
    },
  ],
  [
    "model",
    {
      description: "切换模型",
      async run({ hub, thread, args }) {
        const pi = hub.opened(thread);
        const { models } = await pi.request<"get_available_models">({ type: "get_available_models" });
        const matches = models.filter(({ id }) => id.toLowerCase().includes(args.toLowerCase())).slice(0, MAX_MODELS);
        if (!matches.length) return hub.say(thread, `没有名字包含 ${args} 的模型`);
        const options = matches.map(({ id }) => id);
        const model = matches[(await hub.dialogs.ask(thread, { title: "用哪个模型？", options })) ?? -1];
        if (model) await pi.request<"set_model">({ type: "set_model", provider: model.provider, modelId: model.id });
      },
    },
  ],
  [
    "think",
    {
      description: "调整思考强度",
      async run({ hub, thread }) {
        const pi = hub.opened(thread);
        const { levels } = await pi.request<"get_available_thinking_levels">({ type: "get_available_thinking_levels" });
        const level = levels[(await hub.dialogs.ask(thread, { title: "思考强度？", options: levels })) ?? -1];
        if (level) await pi.request<"set_thinking_level">({ type: "set_thinking_level", level });
      },
    },
  ],
  [
    "compact",
    {
      description: "压缩上下文，可加要求",
      async run({ hub, thread, args }) {
        await hub.opened(thread).request<"compact">({ type: "compact", customInstructions: args || undefined });
        await hub.say(thread, "已压缩上下文。");
      },
    },
  ],
  [
    "stop",
    {
      description: "停止当前任务",
      async run({ hub, thread }) {
        await hub.instance(thread)?.abort();
      },
    },
  ],
  [
    "reset",
    {
      description: "清空上下文，开始新会话",
      async run({ hub, thread }) {
        hub.opened(thread);
        const binding = hub.binding(thread);
        await hub.bind(thread, binding?.project, binding?.parent);
        await hub.say(thread, "已开始新会话。");
      },
    },
  ],
  [
    "status",
    {
      description: "查看当前状态",
      async run({ hub, thread }) {
        const pi = hub.opened(thread);
        const state = await pi.request<"get_state">({ type: "get_state" });
        const lines = [
          `**${hub.binding(thread)?.project}** ${state.isStreaming ? "运行中" : "空闲"}`,
          `- 模型：${state.model?.id ?? "未设置"}（${state.thinkingLevel}）`,
          `- 消息：${state.messageCount} 条`,
          `- 目录：\`${pi.cwd}\``,
        ];
        await hub.say(thread, lines.join("\n"));
      },
    },
  ],
  [
    "close",
    {
      description: "关闭项目；旁会话会连话题一起删除",
      run: ({ hub, thread }) => hub.shut(thread),
    },
  ],
  [
    "start",
    {
      description: "使用说明",
      async run({ hub, thread }) {
        const list = [...commands].map(([name, { description }]) => `- /${name} ${description}`);
        await hub.say(thread, ["每个话题对应一个项目，直接发消息就能和 Pi 对话。", "", ...list].join("\n"));
      },
    },
  ],
]);
