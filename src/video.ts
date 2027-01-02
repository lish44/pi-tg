import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const TIMEOUT_MS = 10_000;

export interface VideoInfo {
  width: number;
  height: number;
  duration: number;
}

/** 读取视频显示时的宽高和秒数。读不到就返回空，视频照常发。 */
export async function videoInfo(path: string): Promise<VideoInfo | {}> {
  try {
    const entries = "stream=width,height:stream_side_data=rotation:format=duration";
    const args = ["-v", "error", "-select_streams", "v:0", "-show_entries", entries, "-of", "json", path];
    const { streams, format } = JSON.parse((await run("ffprobe", args, { timeout: TIMEOUT_MS })).stdout);
    const { width, height, side_data_list = [] } = streams[0];
    const duration = Math.round(Number(format.duration));
    if (!(width > 0 && height > 0 && duration >= 0)) return {};
    // 手机竖拍的视频存的是横的画面加旋转标记
    const rotation = side_data_list.find((data: { rotation?: number }) => data.rotation !== undefined)?.rotation ?? 0;
    return Math.abs(rotation) % 180 === 90 ? { width: height, height: width, duration } : { width, height, duration };
  } catch (error) {
    console.error("读不到视频尺寸：", (error as Error).message);
    return {};
  }
}
