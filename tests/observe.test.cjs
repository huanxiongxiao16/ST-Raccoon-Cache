const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const code = fs.readFileSync(require('node:path').join(__dirname, '../index.js'), 'utf8');
const endpoint = '/api/backends/chat-completions/generate';
const body = JSON.stringify({tool_choice:'none',messages:[{role:'system',content:'【主角当前档案规则】'},{role:'user',content:'synthetic'}]});
const tick = () => new Promise(r => setTimeout(r, 5));
async function until(fn) { for(let i=0;i<100;i++){ if(fn()) return; await tick(); } assert.fail('condition timed out'); }
function harness(getResponse, saved={enabled:true, observeOnly:false,optimize:true}, chatId='private-chat-fixture', crypto=require('node:crypto').webcrypto) {
  const calls = [];
  const fetch = async (...args) => {calls.push(args); return getResponse(...args);};
  const context = {window:{fetch}, SillyTavern:{getContext:()=>({extensionSettings:{st_raccoon_cache:saved},chatId})},
    document:{readyState:'complete', getElementById:()=>null}, 
    setTimeout:(fn,ms)=>ms===1500?null:setTimeout(fn,ms), clearTimeout, TextDecoder, TextEncoder, crypto, 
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

const diagBody = (content, more={}) => JSON.stringify({tool_choice:'none',model:'deepseek-test',chat_completion_source:'custom',
  messages:[{role:'system',content:'【物品规则】'+'A'.repeat(600)},{role:'user',content}],...more});
const rows = h => h.api.getDiagnostics().rows;
async function diagRequest(h, b) {
  await (await h.request(b)).json();
  await until(()=>rows(h).at(-1)?.status!=='waiting' && h.api.getStats().observationsPending===0);
}
test('diagnostics locates differing text block and associates actual usage, no request changes',async()=>{
  const h=harness(()=>json({usage:{prompt_cache_hit_tokens:800,prompt_cache_miss_tokens:200}}));
  const a=diagBody('secret-A-'+ 'x'.repeat(300)), b=diagBody('secret-B-'+ 'x'.repeat(300));
  await diagRequest(h,a); await diagRequest(h,b);
  const [first, second]=rows(h);
  assert.equal(first.status,'baseline'); assert.equal(second.status,'changed');
  assert.equal(second.changeMessage,2); assert.equal(second.changeOffset,0);
  assert.equal(second.sameChars, '【物品规则】'.length+600);
  assert.equal(second.hit,800); assert.equal(second.miss,200);
  assert.equal(second.previous,1); assert.equal(h.calls[1][1].body,b);
  const report=JSON.stringify(h.api.getDiagnostics());
  for(const secret of ['secret-A','secret-B','private-chat-fixture','deepseek-test','A'.repeat(20)]) assert.ok(!report.includes(secret));
  assert.ok(!/[a-f0-9]{64}/.test(report));
});
test('precisely isolates a late changed block, lower bound not a token claim',async()=>{
  const h=harness(()=>json({}));
  await diagRequest(h,diagBody('x'.repeat(800)+'old'));
  await diagRequest(h,diagBody('x'.repeat(800)+'new'));
  const r=rows(h).at(-1);
  assert.equal(r.changeOffset,768);assert.equal(r.changeMessage,2);
  assert.equal(r.sameChars,'【物品规则】'.length+600+768);
  assert.equal(r.hit,null);
});
test('identical requests and appended messages preserve lower bound',async()=>{
  const h=harness(()=>json({}));const a=diagBody('abc');
  await diagRequest(h,a);await diagRequest(h,a);
  assert.equal(rows(h).at(-1).status,'identical');
  const b=JSON.parse(a);b.messages.push({role:'assistant',content:'reply'});
  await diagRequest(h,JSON.stringify(b));
  const r=rows(h).at(-1);assert.equal(r.status,'boundary');assert.equal(r.changeMessage,3);
  assert.equal(r.sameChars,'【物品规则】'.length+600+3);
});
test('changed model, tools and unknown chat are not compared',async()=>{
  const h=harness(()=>json({}));
  await diagRequest(h,diagBody('abc'));await diagRequest(h,diagBody('abc',{model:'different'}));
  assert.equal(rows(h).at(-1).status,'baseline');
  await diagRequest(h,diagBody('abc',{model:'different',tools:[{type:'function',function:{name:'fixture'}}]}));
  assert.equal(rows(h).at(-1).status,'controls-changed');
  const u=harness(()=>json({}),{enabled:true},null);
  await diagRequest(u,diagBody('abc'));assert.equal(rows(u)[0].status,'unknown-chat');
});
test('unsupported browser and non-text, oversized samples safely skip',async()=>{
  const h=harness(()=>json({}),{enabled:true},'chat',null);
  await diagRequest(h,diagBody('abc'));assert.equal(rows(h)[0].status,'crypto-unavailable');
  const t=harness(()=>json({}));const obj=JSON.parse(diagBody('abc'));
  obj.messages[1].content=[{type:'text',text:'fixture'}];
  await diagRequest(t,JSON.stringify(obj));assert.equal(rows(t)[0].status,'unsupported-messages');
  await diagRequest(t,diagBody('x'.repeat(524288)));assert.equal(rows(t).at(-1).status,'too-large');
  await diagRequest(t,diagBody('abc'));assert.equal(rows(t).at(-1).status,'baseline');
});
test('diagnostic results bounded and reset/disable clears data',async()=>{
  const h=harness(()=>json({}));
  for(let i=0;i<12;i++) await diagRequest(h,diagBody('fixture-'+i));
  assert.equal(rows(h).length,10); assert.equal(rows(h)[0].id,3);
  h.api.resetStats(); assert.equal(rows(h).length,0);
  await diagRequest(h,diagBody('fixture'));assert.equal(rows(h)[0].status,'baseline');
  h.api.enable(false);assert.equal(rows(h).length,0);
});
test('in-flight hash reset does not repopulate report; hashing never delays response',async()=>{
  const real=require('node:crypto').webcrypto;
  let release;const gate=new Promise(r=>release=r);
  const delayed={subtle:{generateKey:(...args)=>real.subtle.generateKey(...args),sign:async(...args)=>{await gate;return real.subtle.sign(...args);}}};
  const h=harness(()=>json({}),{enabled:true},'chat',delayed);
  const resp=await Promise.race([h.request(diagBody('fixture')),new Promise((_,rej)=>setTimeout(()=>rej(Error('diagnosis delayed request')),200))]);
  await resp.json();assert.equal(rows(h)[0].status,'waiting');h.api.resetStats();release();
  await tick();await tick();assert.equal(rows(h).length,0);
});
test('parallel requests never associate usage with wrong diagnostic row; overload skips',async()=>{
  const real=require('node:crypto').webcrypto;
  let release;const gate=new Promise(r=>release=r);
  const delayed={subtle:{generateKey:(...args)=>real.subtle.generateKey(...args),sign:async(...args)=>{await gate;return real.subtle.sign(...args);}}};
  let count=0;const h=harness(()=>json({usage:{prompt_cache_hit_tokens:++count,prompt_cache_miss_tokens:10}}),{enabled:true},'chat',delayed);
  const responses=await Promise.all([h.request(diagBody('A')),h.request(diagBody('B')),h.request(diagBody('C'))]);
  await Promise.all(responses.map(r=>r.json()));await until(()=>h.api.getStats().cacheSamples===3);
  assert.equal(rows(h)[2].status,'busy');release();
  await until(()=>rows(h)[1].status!=='waiting');
  assert.deepEqual(Array.from(rows(h),r=>r.hit),[1,2,3]);
  await diagRequest(h,diagBody('D'));assert.equal(rows(h).at(-1).status,'baseline');
});
test('settings panel IDs bind to diagnostic display, report and reset through entry point',async()=>{
  const html=fs.readFileSync(require('node:path').join(__dirname,'../settings.html'),'utf8');
  const elements=Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1],{checked:false,hidden:true,value:'',textContent:'',select(){this.selected=true;}}]));
  const ctx={window:{},SillyTavern:{getContext:()=>({chatId:'fixture',extensionSettings:{st_raccoon_cache:{enabled:false}}})},
    document:{readyState:'complete',getElementById:id=>elements[id]||null,
      querySelector:()=>({appendChild(){}}),createElement:()=>({innerHTML:''})},
    crypto:require('node:crypto').webcrypto,TextEncoder,TextDecoder,
    setTimeout:(f,ms)=>setTimeout(f,ms===1500?0:ms),clearTimeout,
    fetch:async()=>new Response(html),
    console:{debug(){},log(){},warn(){}}};
  ctx.window.fetch=async()=>json({usage:{prompt_cache_hit_tokens:42,prompt_cache_miss_tokens:58}});
  vm.createContext(ctx);vm.runInContext(code,ctx);
  await until(()=>typeof elements['raccoon-enabled'].onchange==='function');
  elements['raccoon-enabled'].checked=true;elements['raccoon-enabled'].onchange();
  for (const x of ['fixtureA','fixtureB']) {
    await (await ctx.window.fetch(endpoint,{method:'POST',body:diagBody(x)})).json();
    await until(()=>ctx.STRaccoonCache.getDiagnostics().rows.at(-1).status!=='waiting'&&ctx.STRaccoonCache.getStats().observationsPending===0);
  }
  assert.match(elements['raccoon-prefix-stats'].textContent,/第2条/);
  assert.match(elements['raccoon-prefix-stats'].textContent,/42\.0%/);
  elements['raccoon-prefix-export'].onclick();
  const report=JSON.parse(elements['raccoon-prefix-report'].value);
  assert.equal(report.rows[1].hit,42);
  assert.equal(report.rows[1].changeMessage,2);
  assert.equal(elements['raccoon-prefix-report'].selected,true);
  elements['raccoon-reset'].onclick();
  assert.equal(elements['raccoon-prefix-report'].value,'');
  assert.equal(elements['raccoon-prefix-report'].hidden,true);
  assert.match(elements['raccoon-prefix-stats'].textContent,/等待/);
});
test('upstream preset stripped marker and absent tool_choice still captures task pair',async()=>{
  const h=harness(()=>json({usage:{prompt_cache_hit_tokens:2,prompt_cache_miss_tokens:8}}));
  const b=JSON.stringify({model:'fixture',messages:[
    {role:'system',content:'【任务切换】以下不是剧情续写。synthetic'},
    {role:'user',content:'现在执行上述记忆整理任务: synthetic'},
    {role:'assistant',content:'<thinking>'}]});
  await diagRequest(h,b);assert.equal(rows(h)[0].evidence,'preset');
  assert.equal(h.api.getDiagnostics().capture.matchedPreset,1);
  assert.equal(h.calls[0][1].body,b);
});
test('source protocol pair with absent tool_choice captures main-api summary',async()=>{
  const h=harness(()=>json({}));
  const b=JSON.stringify({model:'fixture',messages:[{role:'system',content:'【检查记录与最终结果输出协议】\n【摘要复核】'},{role:'user',content:'synthetic'}]});
  await diagRequest(h,b);assert.equal(rows(h)[0].evidence,'protocol');
  assert.equal(h.api.getDiagnostics().capture.matchedProtocol,1);
});
test('valid preset marker on last assistant message is recognized; user-only marker and lone protocol are not',async()=>{
  const h=harness(()=>json({}));
  const marker='[BBS_REQ:bbs-summary-synthetic123]';
  for(const content of [marker,'【检查记录与最终结果输出协议】']) {
    await (await h.request(JSON.stringify({messages:[{role:'user',content}]}))).json();
  }
  assert.equal(rows(h).length,0);assert.equal(h.api.getDiagnostics().capture.noProtocol,2);
  await diagRequest(h,JSON.stringify({messages:[{role:'assistant',content:marker+'\n<thinking>'}]}));
  assert.equal(rows(h)[0].evidence,'marker');
});
test('empty report distinguishes disabled, no route, invalid JSON, unsupported body and nonmatching protocol',async()=>{
  const h=harness(()=>json({}));
  await h.context.window.fetch('/not-a-generate',{method:'GET'});
  await h.context.window.fetch(endpoint,{method:'POST',body:{synthetic:1}});
  await h.request('{bad-json');
  await h.request(JSON.stringify({messages:[{role:'user',content:'ordinary'}]}));
  const d=h.api.getDiagnostics();
  assert.equal(d.rows.length,0);assert.equal(d.capture.enabled,true);
  assert.equal(d.capture.fetchSeen,4);assert.equal(d.capture.generatePosts,3);
  assert.equal(d.capture.unsupportedBody,1);assert.equal(d.capture.invalidJson,1);assert.equal(d.capture.noProtocol,1);
  assert.equal(d.capture.identified,0);assert.equal(d.capture.hook,'top');
  h.api.resetStats();assert.equal(h.api.getDiagnostics().capture.generatePosts,0);
  h.api.enable(false);assert.equal(h.api.getDiagnostics().capture.enabled,false);
});

test('HTTP fallback uses host HMAC with random key, no plaintext report and same prefix finding',async()=>{
  const c=require('node:crypto');
  const httpCrypto={getRandomValues:c.webcrypto.getRandomValues.bind(c.webcrypto)};
  const h=harness(()=>json({}),{enabled:true},'chat',httpCrypto);
  let used=0;
  h.context.SillyTavern.libs={sha256:{hmac:(key,bytes)=>{
    used++;return c.createHmac('sha256',key).update(bytes).digest('hex');
  }}};
  await diagRequest(h,diagBody('fixtureA'));
  await diagRequest(h,diagBody('fixtureB'));
  const r=rows(h).at(-1);
  assert.equal(r.hashBackend,'st-hmac');assert.equal(r.status,'changed');
  assert.equal(r.changeMessage,2);assert.ok(used>0);
  assert.ok(!JSON.stringify(h.api.getDiagnostics()).includes('fixtureA'));
});
test('HTTP without secure random or host HMAC fails closed without blocking fetch',async()=>{
  const h=harness(()=>json({}),{enabled:true},'chat',{});
  h.context.SillyTavern.libs={sha256:{hmac:()=>{throw Error('must not call without randomness')}}};
  await diagRequest(h,diagBody('fixture'));
  assert.equal(rows(h)[0].status,'crypto-unavailable');assert.equal(h.calls.length,1);
});

test('first-message layout identifies public template marker, prepend and changes without text leakage',async()=>{
  const h=harness(()=>json({}));
  const marker='<nvwa_standalone_core>';
  const req=(dynamic, leading='')=>JSON.stringify({model:'fixture',tool_choice:'none',messages:[
    {role:'system',content:leading+marker+'private-'+dynamic+'-'.repeat(300)},
    {role:'system',content:'【角色设定(角色卡设定,只读参考)】private-character'},
    {role:'system',content:'【世界设定(世界书激活的相关设定,只读参考)】private-world-'+dynamic},
    {role:'user',content:'private-story-'+dynamic},
    {role:'system',content:'【检查记录与最终结果输出协议】\n【摘要复核】'}
  ]});
  await diagRequest(h,req('secret-A'));
  await diagRequest(h,req('secret-B','prefix'));
  const [a,b]=rows(h);
  assert.equal(a.taskHint,'summary');assert.equal(a.layout[0].marker,'core');assert.equal(a.layout[0].markerOffset,0);
  assert.equal(b.layout[0].markerOffset,6);assert.equal(b.layout[0].sameAtIndex,false);
  assert.equal(b.layout[1].marker,'character');assert.equal(b.layout[1].sameAtIndex,true);
  assert.equal(b.layout[2].marker,'world-info');assert.equal(b.layout[2].sameAtIndex,false);
  assert.equal(b.changeMessage,1);assert.equal(b.sameChars,0);assert.equal(b.usageState,'no-usage');
  const exported=JSON.stringify(h.api.getDiagnostics());
  for(const value of ['private-','secret-A','secret-B','nvwa_standalone_core','prefix"']) assert.ok(!exported.includes(value),value);
  assert.equal(h.calls[1][1].body,req('secret-B','prefix'));
  // Export objects cannot mutate the internal diagnostic layout.
  b.layout[0].marker='private-mutated';assert.equal(rows(h)[1].layout[0].marker,'core');
});
test('message layout bounded and does not compare across model or tool changes; task hints distinguish compression',async()=>{
  const h=harness(()=>json({}));
  const make=(model,tools)=>JSON.stringify({model,tools,tool_choice:'none',messages:[
    ...Array.from({length:15},()=>({role:'system',content:'synthetic'})),
    {role:'system',content:'【检查记录与最终结果输出协议】\n【压缩复核】'}]});
  await diagRequest(h,make('a'));
  await diagRequest(h,make('b'));
  await diagRequest(h,make('b',[{type:'function',function:{name:'fixture'}}]));
  assert.equal(rows(h)[0].taskHint,'compression');assert.equal(rows(h)[0].messageCount,16);
  assert.equal(rows(h)[0].layout.length,12);
  assert.equal(rows(h)[1].status,'baseline');assert.equal(rows(h)[1].layout[0].sameAtIndex,null);
  assert.equal(rows(h)[2].status,'controls-changed');assert.equal(rows(h)[2].layout[0].sameAtIndex,null);
});
test('nested documented cache count yields validated complement; conflicts are unknown',async()=>{
  const cases=[
    [{prompt_tokens:100,prompt_tokens_details:{cached_tokens:80}},'complete','prompt-details',80,20],
    [{prompt_tokens:100,prompt_tokens_details:{cached_tokens:0}},'complete','prompt-details',0,100],
    [{prompt_tokens:100,prompt_cache_hit_tokens:80,prompt_cache_miss_tokens:20,prompt_tokens_details:{cached_tokens:80}},'complete','direct',80,20],
    [{prompt_tokens:100,prompt_cache_hit_tokens:80,prompt_cache_miss_tokens:20,prompt_tokens_details:{cached_tokens:70}},'incomplete-or-conflicting-cache',null,null,null],
    [{prompt_tokens:100,prompt_tokens_details:{cached_tokens:101}},'incomplete-or-conflicting-cache',null,null,null],
    [{prompt_tokens_details:{cached_tokens:5}},'incomplete-or-conflicting-cache',null,null,null],
    [{prompt_tokens:100,prompt_cache_hit_tokens:'80',prompt_tokens_details:{cached_tokens:80}},'incomplete-or-conflicting-cache',null,null,null],
    [{prompt_tokens:100,prompt_cache_hit_tokens:10,prompt_cache_miss_tokens:100},'incomplete-or-conflicting-cache',null,null,null],
    [{prompt_tokens:100},'no-cache-fields',null,null,null]
  ];
  let i=0;const h=harness(()=>json({usage:cases[i++][0]}));
  for(const [usage,state,source,hit,miss] of cases) {
    await diagRequest(h,body);
    const r=rows(h).at(-1);
    assert.equal(r.usageState,state);assert.equal(r.usageSource,source);
    assert.equal(r.hit,hit);assert.equal(r.miss,miss);
    assert.equal(r.inputTokens,usage.prompt_tokens??null);
  }
  assert.equal(h.api.getStats().cacheSamples,3);
});
test('SSE nested usage and missing usage are distinguished, original response is untouched',async()=>{
  let count=0;const h=harness(()=>new Response(++count===1?
    'data: {"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":45}}}\n\ndata: [DONE]\n\n':
    'data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}}));
  const r=await h.request();assert.match(await r.text(),/cached_tokens/);
  await until(()=>rows(h)[0].usageState==='complete');assert.equal(rows(h)[0].hit,45);assert.equal(rows(h)[0].miss,55);
  await (await h.request()).text();await until(()=>rows(h)[1].usageState==='no-usage');assert.equal(rows(h)[1].hit,null);
});
