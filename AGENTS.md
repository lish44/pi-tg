# pi-tg 开发须知

用法、代码结构和扩展位置见 [README.md](README.md)。这里只写看代码不容易发现的约束。

## 不要做

- 不要读取或输出 `~/.config/pi-tg/config.json`，里面有 bot token。
- 仓库是公开的：代码、测试、文档和提交信息里不要出现本机信息（用户名、主机名、真实路径、临时目录标识、IP、邮箱、Telegram ID），示例一律用虚构的值。
- 服务运行时不要再 `npm start`：同一个 bot 只能有一个接收者，否则报 409。
- 不要擅自运行 `npm run service restart`：它会中断所有话题里正在跑的 Pi。如果你就是从手机启动的，会把自己也停掉。改完请用户决定何时重启。

## 改完必做

```sh
npm run check && npm test
```

- 改动 Pi 交互时再跑 `node test/live.ts`，它会调用真实模型，产生费用。
- 假 Telegram 不校验参数，写错也会通过。用到新的方法或字段时，要对照 https://core.telegram.org/bots/api 。
- 代码要重启服务才生效；`extension/` 在下次启动 Pi 时生效。

## 代码约定

- Node 直接运行 `.ts`，没有构建步骤：导入要带 `.ts` 后缀，不能用 `enum`、构造函数参数属性等需要编译的语法。
- 不加运行时依赖。`@earendil-works/pi-coding-agent` 只用来取类型。
- 注释和界面文字用中文，注释只写原因。

## Pi RPC 的坑

- 只能按 `\n` 分行，不能用 `readline`；扩展可能往 stdout 打印非 JSON 内容，要跳过。
- 任务结束看 `agent_settled`，不是 `agent_end`，后者之后可能还会自动重试。
- 弹窗没有得到回复时 Pi 会一直等，所以中止前要先取消弹窗。
- 官方 `RpcClient` 不能回复弹窗，所以自己写了 `src/pi.ts`。
- `/model`、`/settings` 等内置命令不能通过 `prompt` 执行，要用对应的 RPC 命令实现。

## Telegram 的坑

- 命令名只能有小写字母、数字和下划线，Pi 的命令名由 `src/menu.ts` 双向转换。
- 菜单按聊天设置，不能按话题区分。
- 按钮回传数据最长 64 字节。

## 必须保持的安全约束

- 所有更新先检查主人 ID 和私聊，再做其他处理。
- 小应用运行的是用户批准过的那份源码本身，不能改成批准后再按路径读取。
- 弹窗按钮的键必须随机，防止模型伪造按钮。
- 模型输出发送前要去掉图片和 `tg-button`。
- 对外的错误信息不能带请求网址，网址里有 token。
- 放宽 `extension/danger.ts` 时，`test/unit.test.ts` 里要同时加“放行”和“仍需确认”的例子。
