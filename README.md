# 省级总馆万行典藏借还虚拟表与跨库调拨服务

面向省馆典藏室流通馆员的万行借还巡检台。零运行时依赖：服务端用 Node 原生 `http`，
前端用原生 ES Module + CSS sticky，无打包步骤、无 `node_modules`、无临时数据库。

## 快速开始

```bash
node src/server/server.js          # 默认 http://localhost:8080，PORT 可改
npm test                           # 23 项 node:test 自动化用例
npm run accept                     # 量化验收：首传体积 / 内存净增 / 旧疾复现对照
```

打开浏览器访问 `http://localhost:8080`：

1. 首访只加载分库概览磁贴（古籍善本室 / 外文原刊室 / 社科开架库 / 密集典藏库）；
2. 点磁贴才动态 `import('./virtual-table.js')` 拉取虚拟表模块；
3. 纯键位操作：`↑↓` 逐条、`PgUp/PgDn` 跨页、`Home/End` 首尾、`1-4` 切库、
   `Enter` 开跨库调拨单、`Esc` 回概览。

## 数据：开机确定性现算

`src/server/data.js` 以固定种子的 mulberry32 伪随机在开机时一次性算出 **10400 笔**流水
（1200 + 1800 + 3600 + 3800）。索书号全局唯一（如 `GUJI-0001`、`MJ-3800`），
任何重启结果字节级一致，不落地任何数据文件。

## 前端三大硬约束的实现

| 约束 | 实现 |
| --- | --- |
| 真实挂载行节点锁死常量上限 | 固定大小行对象池 `RENDERED_ROW_CAP = 26`，滚动只复用节点、改 `translateY`，绝不增删 |
| 顶栏 + 左首索书号列双轴锚定 | 表头 `position: sticky; top:0`，索书号列 `sticky; left:0`，交叉格抬高层级 |
| 键盘移动零遮挡 | `revealCursor()` 每次移动后校正 `scrollTop`，光标行越界即贴到恰能整行露出的位置，高亮条永远完整位于固定顶栏之下 |

### 竞态对策：断流清屏法（二选一之其一）

切库刹那 `AbortController.abort()` 中断该库房全部未竟请求，配合单调版本号 `token`：

- 慢回包要么在网络层被中断（`AbortError`），要么回到前端时版本号已失效被直接丢弃，
  **不可能覆写收尾选定库房的视图**，回车发出的索书号严格对准当前库房；
- 内存中只留当前视窗附近一页（60 条）并按页淘汰，切库即整体清空，占用最省、零脏数据。

> 备选「定额温缓存法」未采用：它往返切换更快，但需额外看守缓存淘汰额度与版本失效边界。
> 本实现优先保证根除旧回包覆写与内存可控。

模块为单实例控制器，DOM 事件只绑定一次；重复进入详表时旧实例先 `dispose()`（中断在途请求），
杜绝监听器累积与旧键盘回调操作废弃视图。

## 调拨服务核定规则

`POST /api/transfers` 收到 `{callNo, stackId, generation}` 后依次核定：

1. **索书号存在性**与**库房归属一致性**——归属不符判 `STACK_MISMATCH`，从服务端再堵一次串单；
2. **账本代次**——与服务端当前代次不符判 `STALE_LEDGER`（陈旧快照迟读拒写）；
3. **恒湿封库**——封控中判 `HUMIDITY_SEALED`（HTTP 423）挡回；
4. **当日书车运力**——`cartRemaining <= 0` 判 `CART_FULL`（HTTP 429）拒签；
5. 全部通过才追加封存调拨单并扣减书车；邻侧未封控、运力富余的社科开架库照常审批。

### 账本：追加不可篡改

`src/server/ledger.js` 的生效单据只追加、永不重写：

- 同代次同索书号重复提交幂等返回原单，不重复占运力；
- 账本升版（`POST /api/ledger/bump`）后同一索书号可添签新单；
- 任何 `POST /api/orders/:id/amend` 篡改尝试返回 403 `ORDER_SEALED`，历史单据一字不变；
- 快照含全量单据的 SHA-256，可用于旧首单回查对账。

## 验收对照

`npm run accept` 与 `npm test` 覆盖三线查验：

- **旧疾复现 → 新版证实**：无滚动校正时聚焦行钻进顶栏、无版本控制时慢回包倒灌；
  新版渲染节点恒为 26、零遮挡、连切分库零串号；
- **调拨全链路**：账本升版、陈旧迟读、封库挡回、满载拒签、邻区过审、封存单篡改被拒、旧首单不变；
- **量化指标**：首访传输约 9.5 KB（上限 126 KB，虚拟表模块按需另传）；
  八轮切库后内存净增为负/远低于 14 MB；翻行与切库 p90 由模块内采样，守在 21 ms 内。

## 目录

```
src/server/  data.js(现算) ledger.js(账本) circulation.js(核定) server.js(HTTP)
web/         index.html styles.css overview.js(入口) api.js virtual-table.js(按需模块)
test/        node:test 用例 + 零依赖 DOM 垫片（test/dom-shim.js）
scripts/     accept.mjs 量化验收
```
