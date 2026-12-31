import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export type Transcribe = (audio: Buffer) => Promise<string>;

const run = promisify(execFile);
const MODELS = join(homedir(), ".cache", "whisper");
const MODEL = process.env.PI_TG_WHISPER_MODEL ?? join(MODELS, "ggml-large-v3-turbo.bin");
// 人声检测：没有它，Whisper 会把静音编成“字幕志愿者”之类的话
const VAD_MODEL = join(MODELS, "ggml-silero-v5.1.2.bin");
// 提示词让 Whisper 输出简体和标点，并保留英文术语的原文
const PROMPT = "以下是普通话，夹杂英文编程术语，例如 Claude Code、GitHub、PR、API、TypeScript。";
const TIMEOUT_MS = 5 * 60_000;

let queue: Promise<unknown> = Promise.resolve();

/** 本地语音转文字。排队执行：模型占内存大，而且连发几条时要保持顺序。 */
export const transcribe: Transcribe = (audio) => {
  const result = queue.then(() => whisper(audio));
  queue = result.catch(() => {});
  return result;
};

async function whisper(audio: Buffer): Promise<string> {
  if (!existsSync(MODEL) || !existsSync(VAD_MODEL)) throw new Error("没有找到语音模型，安装方法见 README");
  const dir = await mkdtemp(join(tmpdir(), "pi-tg-voice-"));
  try {
    const source = join(dir, "voice.ogg");
    const wav = join(dir, "voice.wav");
    await writeFile(source, audio);
    await exec("ffmpeg", ["-v", "error", "-i", source, "-ar", "16000", "-ac", "1", wav]);
    const args = ["-m", MODEL, "-l", "zh", "-nt", "-np", "-sns", "--vad", "-vm", VAD_MODEL, "--prompt", PROMPT, "-f", wav];
    return (await exec("whisper-cli", args)).replace(/\s*\n\s*/g, " ").trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function exec(command: string, args: string[]): Promise<string> {
  try {
    return (await run(command, args, { timeout: TIMEOUT_MS })).stdout;
  } catch (error) {
    console.error(error);
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    throw new Error(missing ? `没有安装 ${command}，安装方法见 README` : `语音转写失败（${command}）`);
  }
}
