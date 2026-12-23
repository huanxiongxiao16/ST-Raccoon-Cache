const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const code = fs.readFileSync(require('node:path').join(__dirname, '../index.js'), 'utf8');
const endpoint = '/api/backends/chat-completions/generate';
const body = JSON.stringify({tool_choice:'none',messages:[{role:'system',content:'【主角当前档案规则】'},{role:'user',content:'synthetic'}]});
const tick = () => new Promise(r => setTimeout(r, 5));
async function until(fn) { for(let i=0;i<100;i++){ if(fn()) return; await tick(); } assert.fail('condition timed out'); }
function harness(getResponse, saved={enabled:true, observeOnly:false,optimize:true}) {
  const calls = [];
  const fetch = async (...args) => {calls.push(args); return getResponse(...args);};
  const context = {window:{fetch}, SillyTavern:{getContext:()=>({extensionSettings:{st_raccoon_cache:saved}})},
    document:{readyState:'complete', getElementById:()=>null}, 
    setTimeout:(fn,ms)=>ms===1500?null:setTimeout(fn,ms), clearTimeout, TextDecoder, 
    console:{debug(){},log(){},warn(){}}};
  vm.createContext(context); vm.runInContext(code, context);
  return {context,calls,api:context.STRaccoonCache,fetch, request:(requestBody=body)=>context.window.fetch(endpoint,{method:'POST',body:requestBody})};
}
const json = data => new Response(JSON.stringify(data),{headers:{'content-type':'application/json'}});
test('returns original Response before delayed SSE body finishes; observes final usage, preserves body', async ()=>{
  let controller; const encoder=new TextEncoder();
  const response=new Response(new ReadableStream({start(c){controller=c;}}),{headers:{'content-type':'text/event-stream'}});
  const h=harness(()=>response);
  const returned=await Promise.race([h.request(),new Promise((_,rej)=>setTimeout(()=>rej(Error('blocked on stream')),200))]);
  assert.equal(returned,response);
  controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'));
  const reader=returned.body.getReader();
  const first=await reader.read(); assert.match(new TextDecoder().decode(first.value),/hello/);
  controller.enqueue(encoder.encode('data: {"usage":{"prompt_cache_hit_tokens":0,"prompt_cache_miss_tokens":100,"prompt_tokens":100,"completion_tokens":0}}\n\ndata: [DONE]\n\n'));
  controller.close(); while(!(await reader.read()).done){}
  await until(()=>h.api.getStats().cacheSamples===1);
  assert.equal(h.api.getStats().hitRate,'0.0%');
  assert.equal(h.api.getStats().outputSamples,1);
  assert.equal(h.calls[0][1].body,body);
});
test('reported zero differs from missing/incomplete and invalid counters',async()=>{
  const samples=[
    {prompt_cache_hit_tokens:0,prompt_cache_miss_tokens:100},
    {prompt_cache_hit_tokens:20,prompt_cache_miss_tokens:80},
    {prompt_cache_miss_tokens:1000},
    {prompt_cache_hit_tokens:2000},
    {prompt_cache_hit_tokens:'200',prompt_cache_miss_tokens:100},
    {prompt_cache_hit_tokens:-1,prompt_cache_miss_tokens:100},
    {cache_hit_tokens:0,cache_miss_tokens:0},
    {}
  ];
  const h=harness(()=>json({usage:samples.shift()}));
  for(let i=0;i<8;i++){const res=await h.request(); await res.json(); await until(()=>h.api.getStats().observationsPending===0);}
  const s=h.api.getStats(); assert.equal(s.identified,8);assert.equal(s.cacheSamples,3);
  assert.equal(s.cacheHitTokens,20);assert.equal(s.cacheMissTokens,180);assert.equal(s.hitRate,'10.0%');
});
test('all incomplete cache fields display unknown rather than 0%',async()=>{
  const h=harness(()=>json({usage:{prompt_cache_hit_tokens:0,prompt_tokens:0}}));
  await (await h.request()).json(); await until(()=>h.api.getStats().observationsPending===0);
  const s=h.api.getStats();assert.equal(s.hitRate,'未知');assert.equal(s.cacheSamples,0);assert.equal(s.inputSamples,1);
});
test('ordinary chat mentioning 柏宝书 passes unchanged; no stats clone',async()=>{
  const r=json({usage:{prompt_cache_hit_tokens:90,prompt_cache_miss_tokens:10}});
  const h=harness(()=>r);
  const b=JSON.stringify({tool_choice:'none',messages:[{role:'user',content:'柏宝书是什么？【物品规则】'}]});
  assert.equal(await h.request(b),r);assert.equal(h.calls[0][1].body,b);assert.equal(h.api.getStats().identified,0);
});
test('old optimize settings cannot reorder; explicit setter cannot enable optimization',async()=>{
  const h=harness(()=>json({}));
  const b=JSON.stringify({tool_choice:'none',messages:[{role:'user',content:'first'},{role:'system',content:'【物品规则】fixed'}]});
  assert.equal(h.api.setOptimize(true),false);h.api.setObserveOnly(false);
  await (await h.request(b)).json(); await until(()=>h.api.getStats().observationsPending===0);
  assert.equal(h.calls[0][1].body,b);assert.equal(h.api.getStats().optimized,0);
});
test('reset excludes stale in-flight samples',async()=>{
  let c;const encoder=new TextEncoder();
  const h=harness(()=>new Response(new ReadableStream({start(ctrl){c=ctrl;}}),{headers:{'content-type':'application/json'}}));
  const r=await h.request(); h.api.resetStats();
  c.enqueue(encoder.encode('{"usage":{"prompt_cache_hit_tokens":12,"prompt_cache_miss_tokens":2}}'));c.close();
  await r.json();await tick();assert.equal(h.api.getStats().identified,0);assert.equal(h.api.getStats().cacheSamples,0);
});
test('disabled plugin preserves fetch identity and never observes',async()=>{
  const h=harness(()=>json({}),{enabled:false});assert.equal(h.context.window.fetch,h.fetch);
  await h.request();assert.equal(h.api.getStats().identified,0);
  h.api.enable(true);h.api.enable(false);assert.equal(h.context.window.fetch,h.fetch);
});
test('disable does not clobber another extension wrapper',async()=>{
  const h=harness(()=>json({}));
  const wrapper=h.context.window.fetch; const later=(...args)=>wrapper(...args);
  h.context.window.fetch=later; h.api.enable(false); assert.equal(h.context.window.fetch,later);
  await h.request();assert.equal(h.api.getStats().identified,0);
  h.api.enable(true); await (await h.request()).json();await until(()=>h.api.getStats().observationsPending===0);
  assert.equal(h.calls.length,2);assert.equal(h.api.getStats().identified,1);
});
test('non-JSON and HTTP errors pass through without parsing or retries',async()=>{
  const r=new Response('bad gateway',{status:503,headers:{'content-type':'text/plain'}});
  const h=harness(()=>r);assert.equal(await h.request(),r); assert.equal(await r.text(),'bad gateway');
  assert.equal(h.calls.length,1);assert.equal(h.api.getStats().observationsSkipped,1);
});
test('oversized response skipped without reading the body',async()=>{
  const r=new Response('large',{headers:{'content-type':'application/json','content-length':'3000000'}});
  const h=harness(()=>r);assert.equal(await h.request(),r); assert.equal(await r.text(),'large');
  assert.equal(h.api.getStats().observationsSkipped,1);
});
