/** 命中任意一条就要在手机上确认。这是防误操作的提醒，不是沙箱。新增规则直接加一行。 */
const RULES: [pattern: RegExp, reason: string][] = [
  [/\brm\s+(-\S+\s+)*(-[a-z]*r|--recursive)/i, "递归删除文件"],
  [/\bfind\b.*\s-delete\b/, "批量删除文件"],
  [/\bsudo\b/, "使用管理员权限"],
  [/\b(chmod|chown)\s+(-\S+\s+)*-[a-z]*R/, "递归修改文件权限"],
  [/\b(mkfs|fdisk|diskutil\s+erase\w*|dd\s+.*of=)/, "写入或格式化磁盘"],
  [/\bgit\s+push\b.*(\s-f\b|--force|\s\+)/, "强制推送"],
  [/\bgit\s+(reset\s+--hard|clean\s+-\S*f)/, "丢弃未提交的改动"],
  [/\b(curl|wget)\b.*\|\s*(sudo\s+)?(ba|z)?sh\b/, "下载并直接执行脚本"],
  [/\b(shutdown|reboot|halt)\b/, "关机或重启"],
  [/\b(launchctl|crontab)\b/, "修改系统自启任务"],
  [/\b(npm|pnpm|yarn)\s+publish\b/, "发布软件包"],
];

/** 系统临时目录里的具体路径。含 ..、变量、通配符、引号或以斜杠结尾的都不算。 */
const TEMP_PATH = String.raw`(?:/private)?/(?:tmp|var/folders/[\w+-]+/[\w+-]+/T)(?:/(?!\.\.?(?:[\s/;&|]|$))[\w@%+=:,.-]+)+`;
/** 目标全部在临时目录里的 rm，不需要确认 */
const TEMP_RM = new RegExp(String.raw`(?<=^\s*|[;&|\n]\s*)rm(?:\s+-\w+)+(?:\s+${TEMP_PATH})+\s*(?=$|[;&|\n])`, "g");

/** 返回危险原因；安全则返回 undefined。 */
export function dangerOf(command: string): string | undefined {
  const rest = command.replace(TEMP_RM, "");
  return RULES.find(([pattern]) => pattern.test(rest))?.[1];
}
