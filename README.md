# pa-agentmsg

让同一个 PA 里的助理互发消息、分工跟进话题。用户只需要和主 PA 对话。其他助理可以代主 PA 发消息，主 PA 也能看到自己没参与过的待办。

## 安装

需要 Node.js 24.9 或更新版本，以及 DSH 0.2.2-rc.5。在仓库根目录执行：

```sh
npm install --ignore-scripts
dsh plugin --profile pa add "$PWD/packages/dsh"
dsh --profile pa --dump-config
```

把下面这段放到该 profile 的 `cordis.patch.yml`，通常在 `$DSH_HOME/profiles/pa/` 下。然后用 `dsh --profile pa` 启动。同一个 profile 只设一个主 PA，各助理使用不同的会话编号。省略 `provider` 和 `model` 时沿用 DSH 默认模型。

```yaml
- id: pa-agentmsg
  config:
    dataDir: /home/you/.local/share/pa/pa-agentmsg
    cwd: /home/you/.local/share/pa/workspace
    timeZone: Asia/Shanghai
    agents:
      - id: main
        name: 主PA
        main: true
        session: pa-main
        persona: 说话直接一点，先说要紧的事。
      - id: mail
        name: 邮件助理
        session: pa-mail
        can: [整理邮件, 查找往来]
        subscribes: [mail.*]
      - id: calendar
        name: 日程助理
        session: pa-calendar
        can: [安排日程, 协调时间]
        subscribes: [calendar.*]
        tools: [send, open_topic, read_topic, update_card, watch]
    limits:
      mergeWindowMs: 300
      maxHops: 8
      requestTimeoutMs: 1800000
      topicMaxMessages: 60
      topicMaxAgeMs: 604800000
      noProgressMessages: 10
      maxAttempts: 4
      retryBackoffMs: [5000, 30000, 120000]
      userRetryMs: [5000, 30000, 120000, 600000]
      sendDedupMs: 600000
      cancelQuietMs: 30000
      keepDoneMs: 2592000000
    context:
      idleMinutes: 30
      windowStart: "00:00"
      windowEnd: "09:00"
      timeZone: Asia/Shanghai
      catchUpMinutes: 60
      checkMs: 30000
```

`tools` 配置的是允许使用的工具名。按助理的工作需要加上 profile 已注册的工具，也可以省略这一项。`idleMinutes` 可以是小数，`checkMs` 最小为 100 毫秒。显示时间依次取 `timeZone`、`context.timeZone`、环境变量 `TZ`、`Asia/Shanghai`。夜间窗口默认按 `Asia/Shanghai`，可以用 `context.timeZone` 另设。

## 其他模块怎么接

在 Cordis 插件里通过 `ctx.get("paAgentmsg")` 取服务。前三个方法返回 `{ accepted, duplicate }`。重试时沿用原来的 `id`，收到任一标记后就可以确认收件。

| 方法 | 用途和字段 |
| --- | --- |
| `publish(event)` | 传 `id, source, kind, occurredAt, asked, summary, refs, trust`。可加 `topic` 和 `data`。用户交代过的结果用 `asked: true` 直接发给用户，外部内容用 `trust: "external"`。 |
| `userMessage(message)` | 传 `id, channel, conversation, at, text, attachments`。可加 `replyToKey` 回复一条已发消息，`topic` 指定话题，`cancels` 撤回一条用户消息。没附件时传空数组。 |
| `userAction(action)` | 传 `id, channel, account, conversation, senderId, at, messageId, buttonId`。可加 `key` 指定原消息。 |
| `setUserRecipient(recipient)` | 注册 `async deliver(message)`，返回取消注册的函数。可设 `id`、`priority` 和 `relayChannels`（通道数组或 `"all"`）。 |

收件方用 `message.key` 去重。消息还可带 `topic`、`preferChannel`、`inReplyTo`、`buttons` 和 `attachments`。送达后返回 `{ delivered: true }`。已写入自己的待发队列时返回 `{ delivered: false, reason: "queued" }`，后续由收件方负责送达。其他失败会换通道或稍后再试。

附件带 `kind`、`path` 和 `mime`，可加 `name`、`transcript`。按钮带 `id`、`label`，可加 `style`。

## 命令行和夜间整理

```sh
pa-agentmsg status
pa-agentmsg publish event.json       # 也可以用 - 从标准输入读
pa-agentmsg run --kind dream -- pa-mem-dream /path/to/pa-mem
```

三个命令都接受 `--data-dir`。从源码安装时可用 `./node_modules/.bin/pa-agentmsg`。夜间命令完成后会写入整理结果，DSH 开着时会读入。关机错过定时任务时，systemd 可以补跑。

`~/.config/systemd/user/pa-dream.service`

```ini
[Unit]
Description=整理 PA 记忆

[Service]
Type=oneshot
Environment=PA_DATA_DIR=%h/.local/share/pa
Environment=TZ=Asia/Shanghai
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin
ExecStart=%h/src/pa-agentmsg/node_modules/.bin/pa-agentmsg run --kind dream -- %h/.local/bin/pa-mem-dream %h/.local/share/pa/pa-mem
```

`~/.config/systemd/user/pa-dream.timer`

```ini
[Unit]
Description=每晚整理 PA 记忆

[Timer]
OnCalendar=*-*-* 00:10:00 Asia/Shanghai
Persistent=true

[Install]
WantedBy=timers.target
```

按实际安装位置改路径和 PATH，再运行 `systemctl --user daemon-reload` 和 `systemctl --user enable --now pa-dream.timer`。整理在夜间窗口前六小时内完成时，PA 会等到窗口开始再尝试换上下文。

## 数据和恢复

默认数据目录是 `$PA_DATA_DIR/pa-agentmsg`，其次是 `$DSH_HOME/pa-agentmsg`，再其次是 `~/.dsh/pa-agentmsg`。其中 `agentmsg.db` 保存话题、消息和收发状态，`spool/` 接受待处理的事件文件，坏文件移到 `spool/bad/`。DSH 会话历史由 profile 另行保存。

消息先写入 SQLite。DSH 的唤醒标记只负责叫醒助理，助理开跑时才取消息。失败会重试，重启会补取尚未结算的消息。用户原话已写进会话时，会加一条提醒接着回答。主 PA 的上下文卡片摘要最多约 6000 字，完整列表可用 `read_topic` 查看。

如果通道已经发出消息、进程却在记录结果前中断，重试会沿用原来的交付键，通道需要据此去重。助理收到重发时也应先查外部操作是否已经办成。夜间换上下文会等助理空闲，历史太短时沿用当前上下文。

重发时会列出上次已经开的题和发出的消息。重做时用原来的内容发消息，或用原来的键、原题目开话题，会沿用已记录的编号。

pa-imgateway 的 `paImGateway` 服务负责转换附件，附件按收件顺序交给主 PA，图片会以图片送给模型，转换失败或超过 5 秒时保留附件说明，纯语音用转写作正文。`quietKinds` 默认是 `["voice.ended"]`，命中的事件只入收件箱，用户交代过的结果照常送达，无人订阅的普通事件留在主 PA 的收件箱，等下次唤醒时一起处理。

工具已有结果但模型最后没回话时，主 PA 会接着回答，后台助理会结清已经处理的收件；提醒重试用完后，同一条用户消息只通知一次，用户再开口时带上最多五条待续提醒。
