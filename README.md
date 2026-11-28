# 跨园区参访线路的变换编译与联票确认

时间为活动当天从零起的分钟。pass 字段是一次性票段，不同入口的展示别名可相同。无障碍旅客只可走 accessible 边。readers 给出目标能识别的入口码和最多状态。事件 punch 记一次已完成检票。 每条边的 time 依次给出启程和到达，extra 是经运营方批准以后才上线的边。

资料目录 inputs 包含 tour.route、network.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
