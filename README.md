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
- `GET /shipments/{shipment}` 查询库存与装柜状态。其下 `bins`、`cartons`、`packets` 和 `loads` 支持用 `after`、`limit` 分页。
- `POST /shipments/{shipment}/loads/{load}/cancel` 撤销未签放装柜。 `POST /shipments/{shipment}/loads/{load}/release` 签放，额外提交经办人编号。
- `GET /shipments/{shipment}/loads/{load}/receipt` 下载二进制回执。 `POST /receipts/verify` 解码和核验回执内容及内部一致性。

同包号已确认的同字节重投返回原接收结果。内容冲突、未报前序或无效状态用业务错误区分，失败事务不侦测为已入账。单份二进制输入最多 512 KiB，内层记录和记录数也各有预算。设备包标记为 CQP1，放行回执标记为 CQR1。校验和与摘要用于运输完整性检查；经办人及设备角色来自交接台的登记数据。
