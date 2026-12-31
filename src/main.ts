import { loadConfig, STATE_PATH } from "./config.ts";
import { Hub } from "./hub.ts";
import { State } from "./state.ts";
import { Telegram } from "./telegram.ts";

const config = loadConfig();
const telegram = new Telegram(config.token, config.ownerId);
const hub = new Hub(config, telegram, new State(STATE_PATH));

const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());

try {
  await hub.start();
  console.log("pi-tg 已启动");
  for await (const update of telegram.updates(stop.signal)) hub.handle(update);
} finally {
  await hub.close();
}
