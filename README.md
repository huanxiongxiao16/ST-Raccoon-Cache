# 浣熊缓存助手 (ST-Raccoon-Cache) V0.2

针对 **柏宝书 (ST-BaiBai-Book)** 副 API 请求进行缓存友好型优化的独立 SillyTavern 第三方扩展。

目标：在不牺牲记忆质量的前提下，通过稳定前缀顺序，提高 DeepSeek KV Cache 命中率，降低实际消费。

上游：https://github.com/baibai-git/ST-BaiBai-Book  
初始适配版本：v1.3.7  
DeepSeek 缓存说明：https://api-docs.deepseek.com/guides/kv_cache/

**当前状态：V0.2，已实现保守前缀稳定化优化。默认关闭。**

---

## 技术可行性结论（已独立复核）

经过对柏宝书公开源码（`src/api/client.ts`、`src/memory/engine.ts`、`src/memory/prompts.ts`）与 SillyTavern 扩展机制的独立分析：

- 副 API 请求通过 ST 代理端点 `/api/backends/chat-completions/generate` 发送。
- 请求体具有可识别特征：`tool_choice: 'none'` + 消息内容中包含柏宝书特有标记（如 `[BBS_REQ:...]`、规则标题 `【主角当前档案规则】`、输出协议特征等）。
- SillyTavern 提供 `generate_interceptor` 与相关事件，但副请求为直接 fetch，不经过主对话拦截器路径。
- 因此**独立扩展可通过精准的 fetch 拦截 + 特征匹配**实现识别与优化，无需修改上游源码，也不会影响主聊天或其他请求。
- 无法可靠识别时直接放行，异常时回退原始请求。
- 完全支持安卓端 SillyTavern（纯前端 JS）。

**结论：独立扩展方案可行。**

---

## 功能现状（V0.2）

- [x] 精准识别柏宝书副请求（特征匹配）
- [x] 观察模式（默认）
- [x] 本地统计（请求次数、识别次数、缓存 token、前缀改善次数；不可获得时显示未知）
- [x] 一键开关 / 恢复原始行为
- [x] 保守前缀稳定化优化（将固定规则 system 消息前置，不修改任何内容与角色）
- [ ] 完整设置面板 UI
- [ ] 更细致的世界书拆分（首版不猜测拆分）

默认关闭。开启后默认观察模式（只记录不修改）。

---

## 安装

1. 在 SillyTavern → 扩展 → 安装扩展，填入本仓库地址（私有仓库需有权限或先公开）：
   ```
   https://github.com/huanxiongxiao16/ST-Raccoon-Cache
   ```
2. 重启 SillyTavern。
3. 扩展加载后默认关闭。可通过控制台：
   ```js
   STRaccoonCache.enable(true);          // 启用
   STRaccoonCache.setObserveOnly(false); // 关闭观察，允许优化
   STRaccoonCache.setOptimize(true);     // 开启优化
   STRaccoonCache.getStats();            // 查看统计
   ```

## 卸载

扩展管理中删除即可。不会修改柏宝书数据或记忆存档。

---

## 禁止事项遵守情况

- 不修改柏宝书原仓库
- 不修改/迁移/删除用户记忆
- 不额外调用模型 API
- 不上传用户数据
- 不要求独立服务器
- 不牺牲记忆完整性
- 不未经许可复制上游代码

---

## 后续计划

1. 在观察模式下收集真实请求样本进一步调优识别与重排。
2. 完善设置面板与统计展示。
3. 测试通过后由用户决定是否公开仓库以便 URL 安装。

---

作者：浣熊小  
仅用于个人与测试，未经确认前保持私有。
