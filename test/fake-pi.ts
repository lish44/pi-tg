#!/usr/bin/env node
/** 假的 `pi --mode rpc`：按消息内容触发不同行为，不调用模型。 */
import { basename, join } from "node:path";

let session = process.argv[process.argv.indexOf("--session-id") + 1];
const fork = process.argv.includes("--fork") ? process.argv[process.argv.indexOf("--fork") + 1] : undefined;
const send = (record: object) => process.stdout.write(`${JSON.stringify(record)}\n`);

function reply(text: string): void {
  send({ type: "agent_start" });
  send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } });
  send({ type: "agent_settled", aborted: false });
}

function receive(command: { id: string; type: string; message?: string; confirmed?: boolean; value?: string; modelId?: string }): void {
  if (command.type === "extension_ui_response") {
    reply(`回答=${command.confirmed ?? command.value ?? "取消"}`);
    return;
  }
  const { id, type, message = "", modelId } = command;
  if (message === "crash") {
    console.error("模拟崩溃");
    process.exit(1);
  }
  if (message === "/handoff") session = "handed-off";
  const data = {
    sessionId: session,
    commands: [{ name: "btw:new", description: "终端专用", source: "extension" }, { name: "skill:my-tool", description: "测试技能", source: "skill" }],
    models: [{ id: "small", provider: "p" }, { id: "large", provider: "p" }],
  };
  send({ id, type: "response", command: type, success: true, data });
  if (type === "set_model") reply(`模型=${modelId}`);
  if (type !== "prompt") return;

  if (message === "danger") {
    send({ type: "extension_ui_request", id: "c1", method: "confirm", title: "危险", message: "rm -rf <build>" });
  } else if (message === "input") {
    send({ type: "extension_ui_request", id: "i1", method: "input", title: "版本号？" });
  } else if (message === "app") {
    send({ type: "tool_execution_end", toolName: "telegram_app", isError: false, result: { details: { name: "demo" } } });
  } else if (message === "image" || message === "image-failed") {
    // 真实工具失败时 isError 仍是 false，只是没有 bytes
    const details = { path: join(process.cwd(), "cat.png"), ...(message === "image" ? { bytes: 3 } : {}) };
    send({ type: "tool_execution_end", toolName: "generate_image", isError: false, result: { details } });
    reply(`${message} 完成`);
  } else if (message.startsWith("send ")) {
    const [, name = "", option] = message.split(" ");
    const details = { path: join(process.cwd(), name), caption: "说明", original: option === "original" };
    send({ type: "tool_execution_end", toolName: "telegram_send", isError: false, result: { details } });
    reply(`${message} 完成`);
  } else {
    reply(`${basename(process.cwd())}:${session}:${message}${fork ? ` 分叉自${fork}` : ""}`);
  }
}

let buffer = "";
process.stdout.write("不是 JSON 的杂音\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  const lines = (buffer + chunk).split("\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) receive(JSON.parse(line));
});
process.stdin.on("end", () => process.exit(0));
