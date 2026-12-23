# 测试用例（合成数据）

## 识别测试

```js
// 应识别
const bbsBody = {
  tool_choice: 'none',
  messages: [{ role: 'system', content: '【主角当前档案规则】...' }]
};
console.assert(isBaiBaiRequest(bbsBody) === true);

// 不应识别
const normalBody = {
  messages: [{ role: 'user', content: '你好' }]
};
console.assert(isBaiBaiRequest(normalBody) === false);
```

## 放行测试

非 generate 端点、非 POST、无法解析 body、特征不匹配 → 必须原样转发，不修改。

## 关闭测试

调用 `STRaccoonCache.enable(false)` 后，所有请求恢复原始行为。

## 网络请求

本插件不发起任何额外 fetch / API 调用。
