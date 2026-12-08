# 柑橘装柜交接台

用于离线核对仓库分选、装箱和装柜设备送来的二进制交接包。分选机登记可供应的筐，装箱机逐筐扣减果数与重量，装柜机按箱序占用货物。经办人核对封签、装柜包摘要和申报时间后签放，接收方可离线解码回执，逐箱核对来源。所有内置样本和规则都是合成示例。

## 运行

使用 Node.js 22.15 或本系列更新版本。按锁文件预装开发依赖后执行：

    npm test
    npm run build
    npm run demo
    npm start

服务只监听 127.0.0.1，默认端口 4176。可以设置 `PORT` 和独立的 `CITRUS_QUAY_DB` 文件路径。业务数据使用随 Node.js 提供的 SQLite。外部网络无需可用。

## 数据交接

- `POST /shipments` 接收 JSON 出口批次、设备角色和办理窗口。
- `POST /packets/inspect` 检查二进制格式。 `POST /packets` 核验并记账，两者接收 `application/octet-stream`。
- `GET /shipments/{shipment}` 查询库存与装柜状态。其下 `bins`、`cartons`、`packets` 和 `loads` 支持用 `after`、`limit` 分页；`GET /shipments/{shipment}/bins/{bin}` 按原标签追查筐记录、来源分选包和该标签名下全部装箱份额。
- `POST /shipments/{shipment}/merges` 提交筐标签归并确认；`GET /shipments/{shipment}/merges` 分页列出归并单；`GET /shipments/{shipment}/merges/{merge}` 查看归并状态、各原标签台账与已消耗份额、共享额度剩余和待确认来源；`POST /shipments/{shipment}/merges/{merge}/cancel` 撤销尚未生效的 `pending` 归并。
- `POST /shipments/{shipment}/loads/{load}/cancel` 撤销未签放装柜。 `POST /shipments/{shipment}/loads/{load}/release` 签放，额外提交经办人编号。
- `GET /shipments/{shipment}/loads/{load}/receipt` 下载二进制回执。 `POST /receipts/verify` 解码和核验回执内容及内部一致性。

同包号已确认的同字节重投返回原接收结果。内容冲突、未报前序或无效状态用业务错误区分，失败事务不侦测为已入账。单份二进制输入最多 512 KiB，内层记录和记录数也各有预算。设备包标记为 CQP1，放行回执标记为 CQR1。校验和与摘要用于运输完整性检查；经办人及设备角色来自交接台的登记数据。

## 共用转运筐的标签归并

两条分选线短暂共用同一个转运筐时，两台分选设备会分别留下各自的原标签记录（`bins` 行，编号即标签号）。把两个标签当成两筐，同一批果的额度就可能被装箱扣用两次。归并功能把“现场核对为同一实物筐”的若干原标签关联到**同一份实物额度**，但不改动任何原标签和历史份额：

- 归并确认 `POST /shipments/{shipment}/merges` 为 JSON，提交 `mergeId`、现场核对的实物筐牌 `basketTag`、经办人 `operator`、确认时刻 `at`、核对后的单一额度 `quotaCount/quotaGrams`，以及 2 至 6 个来源 `members: [{ deviceId, binId }]`。`deviceId` 必须是本批次登记为 `sort` 的设备，且与该标签分选包的记录设备一致。
- 只有全部来源标签都已入账、等级一致且各标签记录的果数/重量与核对额度相符（重量允许 75 克秤差）时，归并才立即 `confirmed`。仅凭编号相同不会产生关联；同号但等级、果数或重量不符的筐返回 `MERGE_IDENTITY_CONFLICT`（HTTP 422），归并单与事务全部回滚。
- 若某个来源的分选记录尚未补传，归并单先为 `pending`，响应与 `GET .../merges/{merge}` 明确列出 `pendingMembers`。此后装箱引用尚未入账的标签仍得到 `BIN_PENDING`；引用已入账标签按其原标签台账照常扣减。待补传的旧分选包到达时，记账事务自动完成匹配与核对：一致则归并激活，冲突则整个补传事务回滚（包和筐都不入账），可用 `POST .../merges/{merge}/cancel` 撤销错误的待确认单后重传。
- 归并生效时，共享余额初始化为核对额度减去所有成员标签名下**已确认份额**之和（这些份额是归并前已装箱的真实消耗，只计一次）。之后 `POST /packets` 的装箱份额无论点名哪个原标签，都同时扣减该原标签台账与归并组唯一余额；超额返回 `MERGE_BALANCE`（HTTP 409），`detail` 中给出 `availableCount/availableGrams`。同一箱合并多个成员标签的份额时，组余额按份额顺序连续扣减。
- 追溯不依赖归并表改写：`GET .../cartons/{carton}` 的每份份额仍带原 `bin`、原分选包 `packet` 与摘要；`GET .../bins/{bin}` 反查该原标签名下全部箱份额与装箱包摘要；归并详情给出每个成员标签的记录设备、分选包、原台账剩余和累计消耗。已 `confirmed` 的归并不可撤销；`pending` 归并可由同一经办、同一时刻幂等撤销，不同经办或时间返回 `MERGE_CANCEL_CONFLICT`。
- 台账库版本由 1 迁移到 2：旧 SQLite 文件首次打开时自动建归并表，旧数据与既有回执不受影响。

`npm run demo:merge` 运行合成的完整交错演练（归并先于补传、补传激活、超额拦截、原标签追查、同号异筐拒绝与待确认撤销）。
