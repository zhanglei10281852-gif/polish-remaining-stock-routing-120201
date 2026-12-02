# 抛光台的余量约束与工件转序

厚度、余量、实测行程均为合成长度单位。loss 为当前工装代的已发生去料。ACK 为设备收到请求，stopSeen 为设备实测停稳，pickup 为后站实接。stockMin 约束两面共同消费，不能按面重复分配余量。 去料与厚度区间适用于整个板件，精件还要求每面的工序状态足够。区间端点包含。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
