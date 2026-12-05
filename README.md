# 模型状态角标 dsh-model-status-badge

![预览](docs/preview.svg)

**DeepSeek Harness 插件**：在对话输入框的模型选择列表里，为每个模型实时显示两枚小角标——**连通状态**与**视觉能力**。

> 点一下角标，立即重测该模型。手机网页、桌面网页都能用。

[GitHub](https://github.com/chineseliwei/dsh-model-status-badge) · [Gitee 镜像](https://gitee.com/chineseliwei/dsh)

[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-%E2%89%A50.2.1-blue)](https://dsh.deepseek.ai)
[![License](https://img.shields.io/badge/License-MIT-green.svg)](#开源许可)
[![类型](https://img.shields.io/badge/%E7%B1%BB%E5%9E%8B-UI%20%E6%89%A9%E5%B1%95-orange)](#工作原理)

---

## 它长什么样

打开输入框旁的模型选择按钮，每行模型名后：

| 角标 | 含义 |
|---|---|
| 🟢 已连通 | 完成了一次真实的最小对话往返（悬停可看首字 / 总耗时） |
| 🟡 不稳定 | 瞬时故障重试后仍失败（如限流 429），稍后可能自行恢复 |
| 🔴 失败 | 配置级错误（`AUTH`、`NO_ADAPTER` 等），重试无济于事 |
| ⚪ 检测中 | **仅该行正在探测时**出现 |
| 👁 视觉 | 模型目录声明支持图片输入（`inputModalities` 含 `image`） |

- 还没有结论的行**不显示任何角标**——首次打开列表不会被几十个灰色「检测中」糊满屏
- 「沉默」表示**不知道**，从不冒充「不支持」
- AMD 系列模型自带的负载角标由 `dsh-amd-model-load` 渲染，本插件**原样转发、分毫不动**

## 特性

- ✅ **点击角标立即重测**：无视缓存强制探测；原生 capture 阶段拦截点击，绝不会误选模型；长按不弹出系统复制菜单；键盘 Enter / 空格同样可触发
- ✅ **5 分钟判定缓存**：重复开关菜单零请求零开销
- ✅ **显式探测预算**：单次 10 秒 × 最多 2 次重试，客户端 30 秒兜底——永远不会卡死在「检测中」
- ✅ **并发 3 + 入队去重**：38 个模型的大列表也打不爆任何免费池
- ✅ **凭据零接触**：探测走宿主进程的 Agent 同链路，浏览器侧只发模型名
- ✅ **可逆安装**：不注册常驻服务、不落盘，卸载即恢复原状
- ✅ **新模型零适配**：不写死任何模型清单，接入新模型 / 新 provider 自动生效

## 安装

前置要求：**DSH ≥ 0.2.1**，并先安装探测插件 [`dsh-model-connection-test`](https://github.com/Willmylife/dsh-model-connection-test)。

```sh
# 1. 先装探测插件（若尚未安装）
dsh plugin --profile <你的profile> add github:Willmylife/dsh-model-connection-test

# 2. 安装本插件（二选一）
dsh plugin --profile <你的profile> add github:chineseliwei/dsh-model-status-badge
# 或 Gitee 镜像：
dsh plugin --profile <你的profile> add https://gitee.com/chineseliwei/dsh
```

多数情况无需重启；客户端 bundle 变更如未生效，**刷新页面**即可（手机浏览器建议完全关闭标签页后重开）。

## 使用

装完即生效，无任何配置项。

- **看状态**：打开模型选择列表，角标自动出现
- **手动重测**：点任意行的连通角标 → 变灰「检测中」→ 几秒后出新结果
- **看延迟**：桌面端悬停「已连通」角标，显示首字耗时 / 总耗时
- **不想要了**：在插件管理里停用，列表立刻恢复原样

## 工作原理

本插件是 **UI 扩展**（向 `conversation.input.model.label` 这个 inline slot 注册组件），不是新的能力接缝：

```
┌─ 浏览器 ─────────────────────────────┐
│ 模型选择列表每行 → 本插件的角标组件      │
│   ├─ 连通角标：读本地缓存 / 点击强制重测 │
│   └─ 视觉角标：读本地缓存的模态表        │
└──────┬───────────────────┬───────────┘
       │ POST /model-connection-test/api/test
       │   {provider, model, timeoutMs:10000, retries:1}
       │ GET /model-status-badge/api/models?provider=<id>
┌──────▼───────────────────▼───────────┐
│ 宿主进程（凭据只在这里）                 │
│   ├─ dsh-model-connection-test：真实探测 │
│   └─ 本插件 Host 半：读 llm.listModels   │
└──────────────────────────────────────┘
```

- **连通判定**复用 `dsh-model-connection-test` 的探测接口（对模型真实发起一次 `ping`，输出上限 16 token，全列表扫描只是个位数 token 量级）
- **视觉能力**来自本插件自己的 Host 路由，读宿主 `llm.listModels()` 的 `inputModalities`，每 10 分钟缓存一次，纯本机数据
- 判定缓存 5 分钟；探测失败不写判定，因此失败后 60 秒内不会反复空跑

## 常见问题

<details>
<summary><b>为什么有的模型一直显示「不稳定」？</b></summary>

通常是免费模型源在限流冷却（429）。点它的角标立即重测，冷却期过了就会变绿。如果连点几次都是黄色，等几分钟再试。
</details>

<details>
<summary><b>为什么有的模型显示「失败」？</b></summary>

配置级错误：模型可能已下架、provider 未配置密钥、或没接适配器。重测仍红就是配置问题，不是网络抖动。
</details>

<details>
<summary><b>为什么有的行没有角标？</b></summary>

三种可能：还没轮到探测（并发 3 排队中，几秒后再看）、探测传输失败（静默，60 秒后自动重试）、或没装 `dsh-model-connection-test`（连通角标整组静默，属设计内降级）。
</details>

<details>
<summary><b>AMD 模型的负载角标还在吗？</b></summary>

在。本插件检测到 AMD 行时把渲染权完整交还给 `dsh-amd-model-load`，注入的 props 一个不少，外观行为零改动。停用本插件后列表恢复成「模型名 + AMD 负载角标」。
</details>

<details>
<summary><b>探测会消耗 token 吗？</b></summary>

会，但极少：每次探测是一个 `ping`（输出上限 16 token），每个模型最多每 5 分钟一次、并发 3。视觉能力查询是纯本机目录读取，不联网、零消耗。
</details>

## 目录结构

```
├── index.js           Host 半：/model-status-badge/api/models 路由
├── client.js          客户端半：角标组件 + 探测/模态缓存（核心）
├── cordis.patch.yml   bundle 补丁（一行 insert）
├── package.json       npm 清单 + DSH 扩展字段（dsh.client / dsh.bundle）
├── locale/            中英文案 + 插件市场元数据
├── docs/              市场详情页文案与预览图
├── icon.svg           插件图标
├── README.md          本文档（中文，Gitee/GitHub 主页默认渲染）
├── README.en.md       English readme
└── README.zh.md       指引桩（防双份漂移，指向 README.md）
```

## 兼容性

| 环境 | 状态 |
|---|---|
| DSH ≥ 0.2.1（Web GUI，桌面浏览器） | ✅ |
| DSH Web GUI（手机浏览器） | ✅ 点击重测已按触屏适配 |
| `our-free-model` 等插件接入的模型源 | ✅ 自动跟随，无需配置 |
| 未来新增的模型 / provider | ✅ 全部运行时动态获取 |

## 开源许可

[MIT](LICENSE)
