# Groot3 — BehaviorTree.CPP v4 实时监控工具

**Groot3** 是一个基于 Web 的行为树实时监控面板，兼容 BehaviorTree.CPP v4 的 `Groot2Publisher` ZMQ 协议。  
它是 **Groot2 监控功能的替代方案**，突破了 Groot2 官方版本仅支持 20 个节点的限制，完整实现了黑板变量读取、状态转换录制等高级特性。

> **无需安装客户端。** 机器人上运行一条命令，局域网内任意设备打开浏览器即可监控——手机、平板、远程 SSH 的笔记本，均可访问。

---

## 界面预览

![行为树监控界面](static/sample1.png)

*实际运行实例：行为树实时监控，顶部统计栏显示各状态节点计数，右上角录制按钮*

![黑板变量面板](static/sample2.png)

*点击 ⊞ 按钮展开黑板变量面板，实时显示所有子树的运行时变量值（`task_seq`、`joy_seq`、导航目标坐标等），变化值高亮闪烁*

---

## 快速开始

> **环境要求**：Python 3.8+，机器人端已启用 BT.CPP v4 `Groot2Publisher`

### 方式一：一键启动（推荐）

```bash
chmod +x run.sh
./run.sh
```

脚本自动完成：安装依赖 → 启动服务 → 打开浏览器，全程无需手动操作。

### 方式二：手动启动

```bash
# 安装依赖（仅首次）
pip install -r requirements.txt

# 启动服务
python3 server.py
```

服务启动后监听 `0.0.0.0:8765`，局域网内任意设备打开 `http://<机器人IP>:8765` 即可访问，**无需在客户端安装任何软件**。

---

## 功能特性

| 功能 | 说明 |
|------|------|
| 实时状态监控 | 20 Hz 轮询，节点状态毫秒级更新 |
| 全节点支持 | 无节点数量限制，已验证稳定支持 167+ 节点 |
| 端口值显示 | 实时显示每个节点的输入（In:）/ 输出（Out:）端口当前值 |
| **黑板变量面板** | 实时读取所有子树黑板的运行时变量值，变化高亮，支持 key 搜索 |
| **状态转换录制** | 点击「录制」按钮开始采集，日志面板实时显示节点状态变化历史 |
| 子树折叠/展开 | 点击节点右侧 `+/-` 圆形按钮内联展开/折叠子树 |
| 横/纵布局切换 | 支持左→右横向（`⇄`）和上→下纵向（`⇵`）两种布局 |
| 自动重连 | 连接断开后自动重试，最多 12 次，每次间隔 2s |
| 缩放与平移 | 鼠标滚轮缩放，拖拽平移，一键适应窗口 |
| XML 离线加载 | 点击 `📂` 上传本地 `.xml` 文件离线查看树结构 |
| 状态统计栏 | 左上角实时显示 IDLE / RUNNING / SUCCESS / FAILURE 各状态节点计数 |
| 节点工具提示 | 鼠标悬停显示节点类型（Tag）及全部属性键值对 |

### 节点状态颜色

| 状态 | 颜色 | 边框发光 |
|------|------|---------|
| IDLE | 灰色 `#6c757d` | 无 |
| RUNNING | 琥珀色 `#ffc107` | 有 |
| SUCCESS | 绿色 `#28a745` | 有 |
| FAILURE | 红色 `#dc3545` | 有 |

### 节点类型颜色

| 类型 | 颜色 |
|------|------|
| Sequence / Fallback / Parallel（控制节点） | 粉色 `#ff79c6` |
| Decorator（装饰节点，如 Repeat / RetryUntilSuccessful） | 青色 `#4ecdc4` |
| Action / Condition（叶节点） | 白色 |
| SubTree（子树引用节点） | 浅绿色 `#a8ff78` |

---

## 使用方法

### 连接机器人

1. 在浏览器打开 `http://<服务器IP>:8765`
2. 在顶部工具栏填写机器人地址和端口：
   - **Host**：运行 BT.CPP 的机器人 IP，如 `192.168.107.9`
   - **Port**：`1667`（BT.CPP Groot2Publisher 默认端口）
3. 点击 **连接** 按钮

连接成功后，行为树自动加载并开始 20 Hz 实时刷新，按钮切换为红色 **断开**。

### 黑板变量面板

1. 连接机器人后，点击右下角 **⊞** 按钮打开黑板面板
2. 面板以子树为分组，显示各子树黑板的所有运行时变量名和当前值
3. 变量值发生变化时，对应行短暂高亮（黄色背景闪烁）
4. 顶部搜索框支持按 key 名过滤

> 黑板每 2 秒轮询一次（独立于状态轮询）。

### 状态转换录制

1. 连接机器人后，点击右上角红色 **录制** 按钮开始录制
2. 黑板面板下方自动展开「转换日志」区域，实时追加每次节点状态变化
3. 日志格式：`时间 | 节点名 | 新状态`，最多保留 500 条
4. 再次点击 **停止** 停止录制，点击「清空」清除日志

> 录制利用 BT.CPP 的 `GET_TRANSITIONS` 协议，每秒拉取一次累积的状态转换记录。

### 操作说明

| 操作 | 方式 |
|------|------|
| 缩放 | 鼠标滚轮，或点击右下角 `+` / `−` 按钮 |
| 平移 | 鼠标拖拽画布 |
| 适应窗口 | 点击右下角 `◎` |
| 重置视图 | 点击右下角 `↺` |
| 切换横/纵布局 | 点击右下角 `⇵` / `⇄` |
| 展开/折叠子树 | 点击节点右侧 `−` / `+` 圆形按钮 |
| 查看节点详情 | 鼠标悬停显示 Tooltip |
| 黑板变量 | 点击右下角 `⊞` 开/关面板 |
| 录制转换日志 | 点击右上角 **录制** / **停止** |
| 加载本地 XML | 点击右下角 `📂` |
| 断开连接 | 点击顶部红色 **断开** |

### 机器人端配置（BT.CPP v4）

```cpp
#include <behaviortree_cpp/loggers/groot2_publisher.h>

// 创建行为树后启用发布器（第二参数为端口，默认 1667）
BT::Groot2Publisher publisher(tree, 1667);
```

---

## 架构说明

```
浏览器（任意设备）
    │  HTTP + WebSocket  (port 8765)
    ▼
┌──────────────────────────────────────┐
│           Groot3  server.py          │
│      Flask + Flask-SocketIO          │
│                                      │
│  ┌────────────────────────────────┐  │
│  │        Monitor Thread          │  │
│  │  STATUS  'S'  20 Hz            │  │
│  │  BLACKBOARD 'B'  ~0.5 Hz       │  │
│  │  TRANSITIONS 't'  ~1 Hz        │  │
│  └────────────────────────────────┘  │
└──────────────────────────────────────┘
    │  ZMQ tcp  (port 1667)
    ▼
机器人（BT.CPP v4 Groot2Publisher）
```

- **前端**：纯 HTML/CSS/JS，D3.js v7 渲染 SVG，Socket.IO 接收实时推送
- **后端**：Flask + Socket.IO，后台线程多路复用同一 ZMQ REQ socket 轮询三类数据
- **协议**：完整兼容 BT.CPP v4 Groot2Publisher（协议 ID = 2）

### ZMQ 协议

| 请求 | 字符 | 说明 |
|------|------|------|
| FULLTREE | `T` | 完整 XML 树（含 `_uid`、`_fullpath` 属性） |
| STATUS | `S` | `[uid:u16LE][status:u8]` 重复，状态数组 |
| BLACKBOARD | `B` | payload=子树名(`;`分隔)，reply=MessagePack JSON |
| TOGGLE_RECORDING | `r` | payload=`"start"`/`"stop"`，开关录制 |
| GET_TRANSITIONS | `t` | reply=`[ts:6B][uid:u16][status:u8]` 重复 |

状态值：`0=IDLE  1=RUNNING  2=SUCCESS  3=FAILURE  4=SKIPPED`  
以及：`11=IDLE_FROM_RUNNING  12=IDLE_FROM_SUCCESS  13=IDLE_FROM_FAILURE`

---

## 常见问题

**Q: 连接后没有树显示？**  
A: 确认机器人 BT 节点正在运行，且代码中已创建 `Groot2Publisher`。检查防火墙是否放行 1667 端口（TCP）。

**Q: 黑板面板显示"黑板为空"？**  
A: 可能原因：① 机器人端黑板尚未写入变量；② 子树名称不匹配（罕见）。黑板每 2 秒轮询一次，稍等片刻。

**Q: 显示"连接被拒绝"？**  
A: BT 节点未启动，或端口号错误，默认为 1667。

**Q: 显示"TCP 连接超时"？**  
A: 机器人网络不可达，检查 IP 地址和局域网连接状态。

**Q: 如何从其他设备访问？**  
A: 在运行 Groot3 服务的主机（如 `192.168.107.9`）启动后，局域网内任意设备访问 `http://192.168.107.9:8765`。

**Q: 如何在机器人启动时自动运行 Groot3？**  
A: 将 `python3 /path/to/Groot3/server.py` 加入 systemd 服务或 ROS2 launch 文件。

---

## 文件结构

```
Groot3/
├── server.py              # Flask 后端 + ZMQ 监控线程（STATUS / BLACKBOARD / TRANSITIONS）
├── requirements.txt       # Python 依赖（flask, flask-socketio, pyzmq, msgpack）
├── run.sh                 # 一键启动脚本
├── templates/
│   └── index.html         # 主页面（工具栏 + SVG 画布 + 黑板面板 + 转换日志）
└── static/
    ├── app.js             # 前端逻辑（D3.js 渲染 / 黑板 / 录制 / 状态更新）
    ├── style.css          # 深色主题样式
    ├── socket.io.min.js   # Socket.IO 客户端库
    ├── sample1.png        # 界面截图 1 — 行为树监控主视图
    └── sample2.png        # 界面截图 2 — 黑板变量面板展开
```

---

## License

MIT License
