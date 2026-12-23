# 浣熊缓存助手 (ST-Raccoon-Cache) v0.4.0

SillyTavern 的柏宝书副 API 缓存观察扩展。默认关闭。不修改上游、不修改请求及记忆，不额外调用 API，不上传数据。

## 本次修复

- 非阻塞观察：原始 fetch 响应立即交还给酒馆；后台统计 JSON 或常见 SSE data 帧中的 usage，不等整个流结束才返回。
- 缓存计数保留真实的 0；缺失、负数、非整数或字符串不计作真实计数。仅汇总同时提供有效命中/未命中 token 数的响应，显示覆盖数。无完整计数或总计为 0 时命中率显示「未知」。输入/输出 token 单独统计。
- 缩窄副请求识别：依赖 tool_choice:none 和 system 消息中的柏宝书特定协议标记。不再因为普通聊天提及「柏宝书」而识别。未识别请求完全原样放行。
- **暂停 v0.3 的前缀重排优化**，包括升级前已保存的优化设置。重排改变消息顺序，且固定规则占比不是跨请求公共前缀的证明；不能用它宣称省钱。
- 后台观察最多同时 4 个响应、每个最多 2 MiB、最长 30 秒，超限或无法解析时停止统计。重置不会混入旧请求的统计；关闭时不覆盖其他扩展安装的 fetch 包装器。

统计不是付费账单：中转接口可能省略 usage 或缓存字段；命中率仅代表已获取完整计数的请求。SSE 需要有可解析的 usage 帧；没有则显示统计覆盖不足。避免将未知计数视为 0。

## 安装与升级

1. SillyTavern → 扩展 → 安装扩展，或已有扩展选择更新。
   私有仓库需要使用有权限的 GitHub 连接，仓库不公开。
   https://github.com/huanxiongxiao16/ST-Raccoon-Cache
2. 刷新/重启酒馆。在扩展设置中打开「启用插件」。
3. 观察模式固定启用；优化暂不可启用。卸载扩展不会修改柏宝书记忆。

兼容控制台方法：
```js
STRaccoonCache.enable(true);
STRaccoonCache.getStats();
STRaccoonCache.resetStats();
STRaccoonCache.enable(false);
```

## 离线回归

无需安装依赖或调用模型：
```sh
node --test tests/observe.test.cjs
```
测试覆盖流式首块先于终块交还、完整/缺失/异常计数、零值、普通聊天、不重排请求、重置、关闭及超限回退。仅用合成请求，不含真实聊天、密钥或账单。

尚未在用户的 Android 酒馆或实际中转接口验证。当前版本只修复观测与统计，不承诺命中率提高或费用下降。

上游：https://github.com/baibai-git/ST-BaiBai-Book  
DeepSeek 缓存说明：https://api-docs.deepseek.com/guides/kv_cache/

作者：浣熊小  
仅用于个人与测试，未经确认前保持私有。
