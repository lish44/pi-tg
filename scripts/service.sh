#!/bin/zsh
# 管理开机自启服务：service.sh install | uninstall | restart | logs
set -eu

label=com.pi-tg
root=${0:A:h:h}
plist=$HOME/Library/LaunchAgents/$label.plist
log=$HOME/Library/Logs/pi-tg.log
domain=gui/$(id -u)

case ${1:-} in
  install)
    mkdir -p ${plist:h}
    # 经由交互式 zsh 启动，让 Pi 拿到和终端里一样的环境变量
    cat > $plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string><string>-lic</string>
    <string>exec node src/main.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$root</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>$log</string>
  <key>StandardErrorPath</key><string>$log</string>
</dict>
</plist>
EOF
    launchctl bootout $domain/$label 2>/dev/null || true
    launchctl bootstrap $domain $plist
    echo "已启动，日志：$log"
    ;;
  uninstall)
    launchctl bootout $domain/$label 2>/dev/null || true
    rm -f $plist
    echo "已移除"
    ;;
  restart) launchctl kickstart -k $domain/$label ;;
  logs) tail -n 50 -f $log ;;
  *) echo "用法：npm run service install|uninstall|restart|logs"; exit 1 ;;
esac
