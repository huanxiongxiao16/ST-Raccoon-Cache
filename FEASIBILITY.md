# 技术可行性验证报告

## 1. 请求识别

柏宝书 `src/api/client.ts` 中 `buildRequestBody` 固定添加：
- `tool_choice: 'none'`
- 采样参数归零
- 通过 reverse_proxy 或 custom 模式携带密钥

消息内容由 `engine.ts` + `prompts.ts` 组装，包含稳定的规则块标题与输出协议。

**结论**：可通过 `tool_choice === 'none'` + 内容特征双重匹配可靠识别，非匹配请求完全放行。

## 2. 缓存优化方向

DeepSeek 要求前缀从第 0 token 完全匹配。动态世界书若插在固定规则之前会破坏缓存。

当前柏宝书在独立组装模式下，世界书与历史摘要位置相对固定规则存在可优化空间。首版优先支持独立组装模式，不猜测性拆分世界书。

## 3. 拦截方式

- 主对话 `generate_interceptor` 不覆盖副请求。
- 采用精准 fetch 包装（仅匹配 generate 端点 + 特征），异常时原样转发。
- 已有类似扩展（fetch-retry 等）证明此模式可行且可安全卸载。

## 4. 统计

响应 usage 中可读取 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`（DeepSeek 返回时）。不可获得时标记为未知。

## 5. 风险与回退

- 识别失败 → 放行
- 优化异常 → 使用原始 body
- 关闭插件 → 恢复原始 fetch
- 不记录完整提示词或 API key

**最终结论：独立扩展可可靠实现，建议继续开发。**
