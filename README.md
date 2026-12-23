# 浣熊缓存助手 (ST-Raccoon-Cache) v0.5.3

SillyTavern 的柏宝书副 API 缓存观察扩展。默认关闭。不修改上游、不修改请求及记忆，不额外调用 API，不上传数据。

## v0.5.3：定位首条 system 的变化

- 报告提供最多前12条消息的角色、长度、公开模板标记类型与标记位置；同范围相邻请求增加同位置完整相等标记。它们不是正文或消息来源的保证。另标注摘要/批量/总结协议线索，避免把不同任务混为一谈。
- 增加 usageState，区分无 usage、缺少缓存字段、冲突/不完整计数、读取失败与完整统计。若服务端只给标准 prompt_tokens_details.cached_tokens 与有效 prompt_tokens，可按 [DeepSeek 官方字段说明](https://api-docs.deepseek.com/api/create-chat-completion/) 推算未命中，并标注来源；不会把未知计数当作零。冲突值不汇总。
- 仍只观察，不改消息、不调用额外 API、不上传、不保存正文或指纹。

## v0.5.2：手机/局域网 HTTP 兼容性

- HTTPS/localhost 优先使用原生 WebCrypto HMAC。HTTP 非安全上下文缺少 subtle 时，复用 SillyTavern 已暴露的 js-sha256 HMAC 与 crypto.getRandomValues 生成随机会话密钥，不新增依赖、不传输数据。
- 若安全随机数或内置 HMAC 不可用则明确跳过，不使用弱哈希。报告以 hashBackend 标注 webcrypto 或 st-hmac，均不含密钥与指纹。
- 上游源码复核：SillyTavern 1.20.1 的 public/lib.js 暴露 sha256；柏宝书 1.3.7 的独立、主 API 和预设组装路径真实源码经合成传输验证。
- 对照 https://github.com/SillyTavern/SillyTavern/blob/591f1ebe607ef8939317be695b4c6235b98ae4fc/public/lib.js

## v0.5.1：修复空报告排查

- 核对柏宝书 1.3.7 的公开源码：预设路径会剥除临时 BBS_REQ 标记，跟随主 API 路径未必携带 tool_choice。新增预设任务头与收尾指令联合匹配、摘要/汇总检查协议组合，以及末尾 assistant 的原始请求标记识别。普通主聊中的单个用户关键词仍不匹配。
- 报告新增 enabled、hook、fetchSeen、generatePosts、unsupportedBody、invalidJson、noProtocol、identified 与分类计数。即使没有识别请求，也能区分关闭、无生成请求、无法读取请求体和未命中协议。wrapped-or-replaced 表示外部包装器或其他扩展替换，不能单凭这一项认定钩子失效。
- 仍为只读观察，不增加 API 调用、不修改或重排请求、不导出请求正文。刷新后计数重新开始。上游参考：https://github.com/baibai-git/ST-BaiBai-Book/blob/c0ecedb5c84fec74f4f485b14e88e39f39415df9/src/api/client.ts

## v0.5.0 新增：本地前缀诊断

- 对同一已知会话、相同声明模型/来源/路由的相邻已识别请求，逐消息比较元信息与 256 UTF-16 字符单元分块的会话内 HMAC 指纹，显示首次变化消息/角色、变化区间与已确认相同字符前缀下界。工具定义或工具选择改变时不比较。
- 前缀长度是客户端 messages 的文本字符单元估算，**不是 token 数或服务端缓存预测**；中转层和服务端可能改变最终输入。显示同次响应的真实缓存命中（仅完整用量），缺失为未知。
- 最近 10 条数字/状态可复制报告不含聊天正文、指纹、会话 ID、模型地址或密钥。指纹仅在当前页面内存保留，刷新/关闭/重置清除基线与诊断；不上传、不持久化，不发送额外 API 请求。
- 非纯文本、未知会话、无 Web Crypto 或酒馆内置安全哈希接口、超过 512 Ki UTF-16 单元/512 条消息或诊断繁忙时明确跳过；最多两个待诊断请求，每批最多 16 次 HMAC，不阻塞原请求返回。
- 请正常使用柏宝书后复制诊断报告定位变化，不需额外制造付费请求。观察模式仍不修改任何请求。

## v0.4.0 修复

- 非阻塞观察：原始 fetch 响应立即交还给酒馆；后台统计 JSON 或常见 SSE data 帧中的 usage，不等整个流结束才返回。
- 缓存计数保留真实的 0；缺失、负数、非整数或字符串不计作真实计数。仅汇总同时提供有效命中/未命中 token 数的响应，显示覆盖数。无完整计数或总计为 0 时命中率显示「未知」。输入/输出 token 单独统计。
- 缩窄副请求识别：依赖 tool_choice:none 和 system 消息中的柏宝书特定协议标记。不再因为普通聊天提及「柏宝书」而识别。未识别请求完全原样放行。
- **暂停 v0.3 的前缀重排优化**，包括升级前已保存的优化设置。重排改变消息顺序，且固定规则占比不是跨请求公共前缀的证明；不能用它宣称省钱。
- 后台观察最多同时 4 个响应、每个最多 2 MiB、最长 30 秒，超限或无法解析时停止统计。重置不会混入旧请求的统计；关闭时不覆盖其他扩展安装的 fetch 包装器。

统计不是付费账单：中转接口可能省略 usage 或缓存字段；命中率仅代表已获取完整计数的请求。SSE 需要有可解析的 usage 帧；没有则显示统计覆盖不足。避免将未知计数视为 0。

## 安装与升级

1. SillyTavern → 扩展 → 安装扩展，或已有扩展选择更新。
   https://github.com/huanxiongxiao16/ST-Raccoon-Cache
2. 刷新/重启酒馆。在扩展设置中打开「启用插件」。
3. 观察模式固定启用；优化暂不可启用。卸载扩展不会修改柏宝书记忆。

兼容控制台方法：
```js
STRaccoonCache.enable(true);
STRaccoonCache.getStats();
STRaccoonCache.getDiagnostics();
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
仅用于个人与测试。
