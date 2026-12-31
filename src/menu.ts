/** Telegram 命令菜单：把 Pi 的扩展命令、提示词模板和技能也放进去。 */
import type { PiCommand } from "./pi.ts";

export interface MenuItem {
  command: string;
  description: string;
}

const MAX_ITEMS = 100;
const NAME_LIMIT = 32;
const DESCRIPTION_LIMIT = 60;
/** pi-btw 插件的命令依赖终端悬浮窗，在手机上看不到结果 */
const TERMINAL_ONLY = /^btw:/;
const ORDER: PiCommand["source"][] = ["prompt", "skill", "extension"];

/** Telegram 只允许小写字母、数字和下划线，例如 skill:my-tool → skill_my_tool。 */
function menuName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, NAME_LIMIT);
}

/** 自己的命令排在前面，重名时也以自己的为准。 */
export function buildMenu(own: MenuItem[], pi: PiCommand[]): MenuItem[] {
  const items = new Map(own.map((item) => [item.command, item]));
  const usable = pi.filter(({ name }) => !TERMINAL_ONLY.test(name));
  const sorted = usable.toSorted((a, b) => ORDER.indexOf(a.source) - ORDER.indexOf(b.source));
  for (const { name, description, source } of sorted) {
    const command = menuName(name);
    const text = [...(description?.trim() || source).replace(/\s+/g, " ")].slice(0, DESCRIPTION_LIMIT).join("");
    if (!items.has(command)) items.set(command, { command, description: text });
  }
  return [...items.values()].slice(0, MAX_ITEMS);
}

/** 把菜单里的名字还原成 Pi 的命令，其他文字原样返回。 */
export function restoreCommand(text: string, pi: PiCommand[]): string {
  const [head = "", name] = /^\/(\w+)(?:@\w+)?(?=\s|$)/.exec(text) ?? [];
  const match = pi.find((command) => command.name === name) ?? pi.find((command) => menuName(command.name) === name);
  return match ? `/${match.name}${text.slice(head.length)}` : text;
}
