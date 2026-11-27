# 集锦

Windows 桌面 Edge 的 MV3 扩展，以经典集锦的单列列表和详情工作流为基准。集锦、笔记、摘录和本地图像直接写入你选择的非 C 盘目录。源码无框架、无运行依赖，未发布到扩展商店。

## 加载与数据文件夹

1. 将安装包解压到 D、E 等盘的安装文件夹。打开 `edge://extensions`，启用开发人员模式，选择“加载解压缩的扩展”，指向包含 `manifest.json` 的解压文件夹（源码安装时是 `extension`）。重开浏览器后仍需允许开发人员扩展。
2. 首次打开侧栏（`collection.html?panel=1`）或独立标签页（`collection.html`）时，可直接就地点击“选择数据文件夹”；也可打开“扩展选项”（`setup.html`）或在集锦更多菜单中选择“数据文件夹”。在系统选择器中选择位于 **D、E 等非 C 盘的专用文件夹**。工具栏浮层（`collection.html?popup=1`）因系统选择器和权限弹窗会导致浮层关闭，会自动跳转到设置页完成选择或授权。
3. 没有主文件时，这次选择会建立 `collections.json`；已有本扩展的有效文件时读取原数据，并自动广播状态变更、重建网页右键菜单。未知格式、损坏文件、不支持的版本或与 `collections.json` / `assets` 同名的冲突条目会明确给出中文报错，不初始化覆盖。
4. 浏览器只能确认目录名，无法可靠返回 Windows 绝对路径或盘符。请在选择器及 Windows 文件管理器确认实际落盘位置。扩展不会未经选择建立 `D:\EdgeCollections` 等示例路径。
5. 关闭界面或浏览器后重开，若权限未保持：
   - 在侧栏或独立标签页中，可直接点击“重新授权「<目录名>」”就地恢复读写权限（或点击“更换文件夹”），授权后自动同步所有已打开视图和右键菜单，无需跳转设置页。
   - 在设置页中，“重新授权”按钮仅在需要授权时启用，选择或初始化期间按钮自动防重入；若 Edge 权限提示提供持久访问选项，允许后可减少重启后的重复授权。
   - 授权失效时右键收集会打开设置页，重新授权后需重试本次收集，内容不会持久排队。重装扩展后可重新选择原目录。

文件夹不可用、权限失效或提交失败时，不显示保存成功，不改存到 C 盘。更换目录不会迁移或删除原数据。请勿在扩展写入时由另一程序同时编辑主文件；没有跨程序锁、备份服务或资料迁移功能。

```text
所选目录/
  collections.json
  assets/
    <生成的 UUID>.png|jpg|gif|webp
```

外部 JSON 是权威内容。IndexedDB 数据库 `edge-collections-metadata`、仓库 `metadata` 只有 `directoryHandle` 和 `preferences` 两个 key；偏好仅含 `theme`、`pinned`、`lastCollectionId`，不保存内容副本或待写队列。浏览器安装信息、目录句柄和缓存仍由浏览器管理，不承诺整个浏览器在 C 盘零写入。

## 使用

- 界面形态：工具栏浮层（`collection.html?popup=1`）保留独立标题栏、固定图标和关闭按钮；固定到侧栏（`collection.html?panel=1`）后隐藏多余的扩展关闭按钮，列表页复用 Edge 原生侧栏标题并合并为单行紧凑工具栏（新建集锦、SVG 固定图标、更多菜单），详情页仅保留紧凑返回栏与集锦名；普通标签页打开 `collection.html` 时按桌面宽度自适应居中显示（最大 720px）。
- 新建集锦后，点击“添加当前页”收集当前普通网页。列表封面悬停的加号也可直接保存当前页到对应集锦。进入集锦时立即渲染已加载内容并保留已缓存的本地图片 URL，不闪烁、不重复刷新。
- 在网页、链接、图片或选中文字上右键，“添加到集锦”列出已有集锦及“新建集锦…”。新建入口在侧栏打开目标选择/命名对话框（选择已有集锦时自动隐藏新集锦名称输入框），不改变工具栏的固定偏好；在授权失败时要求设置，不持久化此次捕获。
- 拖拽：可将网页链接、图片、选中文字拖到列表中的集锦、已打开的空集锦或详情空白处（追加到末尾），或悬停在详情卡片上方插入。拖动集锦行到其他行前或列表底部空白处可调整顺序；拖动详情条目可在集锦内调整顺序或追加到末尾。拖拽经过子元素不闪烁，按位置显示顶部插入线（`.drop-before`）或目标高亮（`.drop-target`）。附注始终随所属条目保存、排序和拖动。页面上的拖拽监听只在用户开始拖拽时读取来源，不后台爬取；在 `edge://` 等非普通网页拖入相对链接时给出中文提示。
- 更多菜单可以将**当前窗口**的普通网页标签保存为新集锦，使用有界并发（最多 4 路）和超时保护，严格保持原标签顺序，并明确报告已保存和跳过的标签数量。
- 网页卡片保留标题、来源、可取得的本地预览与图标。网站提供 OG/JSON-LD 等可识别商品元数据时显示对应价格/评分；无元数据不虚构商品信息。网页图标按优先级收集多个候选（优先 PNG/WebP 图标与 `apple-touch-icon`，再尝试 `.ico`），逐个尝试直到取得有效光栅图标；无可用图标时显示来源域名。
- 图像捕获与回退：图片卡片必须取得实际 PNG/JPEG/GIF/WebP 文件才能保存，单图限制 15 MiB、请求默认 10 秒超时。当匿名无 Referer 请求遭遇防盗链（如 HTTP 403）或需要登录态时，在用户主动触发的采集流程中会依次回退到来源标签页上下文抓取（携带页面 Referer 与会话 Cookie）和扩展后台携带凭据请求，并始终执行严格的 PNG/JPEG/GIF/WebP 魔数校验。HTML、SVG、ICO 等非光栅数据仍明确拒绝，不写入损坏文件；无法取得的网页预览可缺失，独立图片失败不会冒称成功。
- 笔记与附注：可添加独立笔记，或通过卡片右键/更多菜单添加、编辑或**删除附注**（编辑附注对话框内也提供“删除附注”按钮，删除附注会干净移除 JSON 中的 `annotation` 字段且保留原卡片）。编辑器支持粗体、斜体、下划线、编号/项目符号列表、标题 1–3（随光标位置同步标题级别下拉框）、背景色和显式保存；取消不提交。
- 删除与分级确认：集锦/条目右键或顶部控制栏提供改名/改标题、单项复制和删除，复选框与更多按钮不遮挡卡片文字，选中卡片清晰高亮。**删除整个集锦（单个或多个）或批量删除 2 个及以上条目时会弹出确认对话框**（支持 `Enter` 确认、`Esc` 取消），**删除单个条目或单条附注则立即执行**。
- 排序：按名称升序、创建时间或最近使用时间倒序；取消排序恢复持久的手动顺序。拖动自动排序中的内容，会以当前显示顺序进入手动排序。相同排序值保持原先顺序，重复 URL 保留各自条目。
- 打开与复制：单项打开来源网页；详情更多菜单的“打开全部”使用新窗口，列表集锦右键另有当前窗口入口。单项、所选、详情全部复制提供 HTML 和纯文本两种剪贴板表示，包含标题、链接、出处、图像及笔记格式；复制失败不伪装成纯文本降级。
- 外观与键盘：更多菜单提供浅色/深色/跟随系统（设置页同步遵循该主题）。键盘支持 Tab 导航、方向键移动、Enter 打开、Space 选择、Ctrl+A 全选、Delete 删除所选、Esc 取消选择/菜单、Shift+F10 打开行菜单；任意模态对话框打开时背景快捷键自动隔离，提交异常或取消后按钮状态自动恢复。
- 快捷键：申请 `Ctrl+Shift+Y`，实际注册受 Edge/系统保留键影响。菜单显示注册结果并提供 `edge://extensions/shortcuts` 设置入口；不保证接管原浏览器快捷键。

当前版本不包含账号同步、Office/Pinterest 直送、Bing 推荐/关注、搜索、标签、AI、全文离线归档、导入导出、`nativeMessaging` 或本地小助手。当前网页权限不解禁浏览器内部页、扩展商店受限页或任意本地文件；复杂 iframe、特殊图片和跨容器拖拽仍按实际 Edge 结果说明。

## 权限

`sidePanel` 用于侧栏；`contextMenus` 用于右键收集；`scripting` 用于用户指定网页的元数据读取及防盗链图片页内回退；`clipboardWrite` 用于用户复制。`http://*/*` 和 `https://*/*` 主机权限允许访问普通网页并取得图像，安装提示会展示广泛网页访问能力。页面元数据及图像请求仅由用户收藏动作触发；内容脚本只注册拖拽监听，不记录浏览历史。没有 `tabs`、`storage`、`history`、`cookies`、`downloads`、`clipboardRead` 或其他额外权限。

## 开发/验收入口

```bash
for file in extension/*.js; do node --check "$file" || exit 1; done
node --test extension/tests/collection-data.test.mjs
```

零依赖 Node 测试（`node:test` + `node:assert/strict`）覆盖：
- `model.js`：数据结构校验、排序投影、`collection.move` 移至末尾（`beforeId: null`）、`item.move`、`selectContent`、`referencedAssets`，以及 `item.update` 附注新增/修改/删除（`patch: { annotation: null }` 干净删除字段）。
- `storage.js`：内存目录/文件句柄替身验证未知 `collections.json` 保护、`TypeMismatchError` / `NotFoundError` / `InvalidStateError` / `QuotaExceededError` 中文报错、`writable.write`/`close` 失败原子中止、PNG/JPEG/GIF/WebP 魔数校验、`removeUnusedAssets` 仅清理未引用管理资产、`createOperationQueue` 串行与异常不污染队列，以及 `indexedDB.open` `onblocked` 拒绝处理。
- `rpc.js`：正常响应、错误透传、默认超时（普通 20 秒 / `capture.allTabs` 60 秒）与超时拒绝（`error.code === "timeout"`）。
- `capture.js`：`readPageMetadata` 多候选 `faviconUrls` 排序（PNG/WebP 与 `apple-touch-icon` 优先于 `.ico`）、`normalizeCapture` 保留 `faviconUrls`、`readDroppedContent` 在缺失或 `edge://` 回退 URL 时抛出本地化 `CollectionError`（无原始 `TypeError`）、`fetchImageBlob` 超时、15 MiB 体积上限、三阶段防盗链/登录态回退（含实际页内采集函数执行）与非光栅格式拒绝。
- `background.js`：`directory.initialize` 面对已有文件时仍重建菜单并广播 `state.changed`、`directory.sync` 同步与广播、一次性 `feedback` 消费（后续变更不回放）、慢抓图期间只读 `state.get`/`asset.get`/`commands.get` 不被写入锁阻塞、`capture.allTabs` 有界并发与标签顺序保持、多候选 favicon 顺序尝试、`capture.commitPending` 在广播前清理待提交状态、`preferences.set` 与启动恢复将未固定浮层指向 `collection.html?popup=1`。
- 静态合同：`manifest.json`、`collection.html`、`setup.html`、`ui.css` 的「集锦」命名、`default_popup`、内联 SVG、分级确认对话框及全部文档化稳定选择器。

浏览器、DOM/目录/IndexedDB 的行为替身不替代真实 Edge 平台验收。面板外壳由 Edge 管理，安装包包含扩展运行文件和本说明，不含测试驱动、测试 profile、用户数据或本地程序。

设置页稳定入口：`#choose`、`#reconnect`、`#initialize`、`#refresh`、`#status`、`#directory-name`（`#initialize` 仅在已连接目录缺少主文件时显示）。

共用界面稳定入口：`#new-collection`、`#add-current`、`#add-note`、`#more`、`#back`、`#pin`、`#close`；连接引导 `#directory-required`、`#setup`、`#directory-secondary`；行 `.collection-row[data-id]`，卡片 `.card[data-id]`，选择框 `.row-check[data-id]`；顶部 `#copy-selected`、`#delete-selected`。命名对话框 `#name-dialog / #name-input / #name-form`，笔记对话框 `#note-dialog / #note-title / #note-editor / #note-save / #note-delete-annotation`，格式按钮 `[data-command]`、标题 `#note-heading-level`、颜色 `#note-colors [data-color]`；分级确认对话框 `#confirm-dialog / #confirm-form / #confirm-cancel / #confirm-ok`；上下文菜单 `#menu [role=menuitem]`。

所有 RPC 使用 `channel: "edge-collections"`，仅接受本扩展页面，客户端 `rpc()` 带超时保护（默认 20 秒，`capture.allTabs` 默认 60 秒，超时拒绝并附带 `error.code === "timeout"`）：

```js
const send = (type, payload = {}) => chrome.runtime.sendMessage({
  channel: "edge-collections", type, ...payload,
});
const response = await send("state.get");
// {ok:true,result} 或 {ok:false,error:{code,message,causeName?}}
```

`state.get` / `directory.sync` / 内容变更结果包含 `directory:{configured,name,permission,status}`、`preferences`、`data`、`pendingCapture`、`feedback`。目录状态为 `unselected / permission_required / missing_file / ready`；未选/未授权时 `data:null`。后台产生的 `feedback` 仅在 `state.get` 消费一次后立即清空，后续变更不重复返回。内容提交或目录同步成功后发送不含内容的 `state.changed` 通知。保存后资产清理失败通过 `warnings` 报告，不掩盖已提交的主文件。

| 类型 | 必要字段 | 含义 |
| --- | --- | --- |
| `state.get`、`directory.sync`、`directory.initialize` | 无 | 读取状态并消费一次反馈 / 同步目录并广播与重建菜单 / 缺少主文件时建立（已有文件同样重建菜单并广播）；未知文件失败 |
| `collection.create/rename/delete/move/touch` | `name`；或 `collectionId,name`；或 `collectionIds`；或 `collectionId,beforeId`；或 `collectionId` | 新建、改名、范围删除、手动移动（`beforeId: null` 移至末尾）、最近使用 |
| `collections.sort`、`items.sort` | `mode:manual/name/created/used`；条目还需 `collectionId` | 持久排序方式，保留手动数组 |
| `item.add` | `collectionId,item,beforeId?` | 网页/摘录/笔记；图片走捕获/图像接口 |
| `item.update/delete/move/touch` | `collectionId,itemId,patch`；或 `collectionId,itemIds`；或 `collectionId,itemId,destinationCollectionId?,beforeId?`；或 `collectionId,itemId` | 编辑（`patch: { annotation: null }` 删除附注）、范围删除、拖动、最近使用 |
| `capture.current/drop/context/allTabs` | `collectionId`；或 `collectionId,capture,beforeId?`；或 `collectionId,info,tab`；或 `name` | 当前页、拖入、右键、当前窗口普通标签（网络抓图在写入锁外执行） |
| `capture.prepare/commitPending/cancel` | `info,tab`；或 `name`/`collectionId`；或无 | 右键新建时的内存目标选择，不是持久捕获队列 |
| `scope.open` | `scope:{collectionId,itemIds?}` 或 `{collectionIds}`；`target:newWindow/currentWindow`；`windowId?` | 按显示顺序打开来源；返回 `opened` 及可能的 `warning` |
| `image.add`、`asset.get` | `collectionId,title,sourceUrl,image:{mime,base64}`；或 `path` | 合成验收图像写入/读取，限定管理资产路径 |
| `preferences.set`、`commands.get` | `patch`；或无 | 允许的偏好（未固定时弹出指向 `collection.html?popup=1`）/ 实际快捷键注册 |

独立笔记为 `{type:"note",title,text,html,background}`；卡片 `annotation` 为 `{text,html,background}`（删除后移除该属性，不写入 `null`）。HTML 在粘贴/显示/复制边界清洗，仅保留支持的文本格式，不执行页面或数据文件中的脚本。旧验证版的文字笔记/文字附注仍可读取。

模型模块拥有格式/版本、输入合同、作用范围、排序投影和变更；`storage.js` 拥有句柄/偏好、权限查询、外部读写、资产与队列；`capture.js` 拥有普通网页、拖入输入与三阶段图片抓取；`notes.js` 拥有富文本清洗；`clipboard.js` 在用户动作中写剪贴板；`rpc.js` 拥有超时保护的消息通道。后台仅对 `collections.json` 写入提交使用串行 `commitQueue`（偏好更新独立使用 `preferencesQueue`），只读查询和远程网络抓图不阻塞在写入锁上；写入成功界限是 `writable.close()` 完成。

图像已提交而后续 JSON 失败时，不返回保存成功；新产生的未引用图像可能留在所选目录。删除只清理原主文件引用且不再使用的管理资产，不删除用户其他文件或整个目录。没有扫描目录并删除未知文件的清理功能。
