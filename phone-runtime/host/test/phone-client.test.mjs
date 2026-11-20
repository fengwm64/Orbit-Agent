import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { PhoneClient, PhoneRequestError } from '../src/client/phone-client.mjs';
const png = Buffer.from([137,80,78,71,13,10,26,10]);
function frame(overrides = {}, image = png) {
  const metadata = Buffer.from(JSON.stringify({ protocolVersion: 2, sessionEpoch: 'epoch', captureId: 'capture',
    commitEligible: true, stability: 'stable', inputFocusVerified: true, dynamicRegions: [],
    screenshot: { metadata: { mimeType: 'image/png', byteLength: png.length } }, ...overrides }));
  const prefix = Buffer.alloc(4); prefix.writeUInt32BE(metadata.length);
  return Buffer.concat([prefix, metadata, image]);
}
async function serverClient(t, handler, timeout = 500) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return new PhoneClient(`http://127.0.0.1:${server.address().port}`, timeout);
}
function json(response, body, status = 200) {
  response.writeHead(status, {'Content-Type':'application/json'}); response.end(JSON.stringify(body));
}
function binary(response, bytes) {
  response.writeHead(200, {'Content-Type':'application/octet-stream'}); response.end(bytes);
}
test('截图通过单次 POST 传输 PNG 和视觉元数据，不需要根节点', async t => {
  const client = await serverClient(t, (request,response) => {
    assert.equal(request.method,'POST'); assert.equal(request.url,'/capture'); binary(response,frame());
  });
  const capture = await client.capture();
  assert.equal(capture.captureId,'capture'); assert.deepEqual(capture.screenshot.data,new Uint8Array(png));
  assert.equal(capture.stability,'stable'); assert.equal(capture.inputFocusVerified,true);
});
test('拒绝截断、错误格式、旧版本以及缺少截图的响应', async t => {
  let bytes;
  const client = await serverClient(t, (_request,response) => binary(response,bytes));
  for (const invalid of [Buffer.alloc(2), frame({},Buffer.alloc(2)), frame({},Buffer.alloc(8)),
    frame({protocolVersion:1}), frame({screenshot:null},Buffer.alloc(0))]) {
    bytes=invalid; await assert.rejects(client.capture());
  }
});
test('缺少 inputFocusVerified 布尔的响应按旧观察协议拒绝', async t => {
  let bytes = frame({inputFocusVerified:undefined});
  const client = await serverClient(t, (_request,response) => binary(response,bytes));
  await assert.rejects(client.capture(),/观察协议/);
  bytes = frame({inputFocusVerified:'true'});
  await assert.rejects(client.capture(),/观察协议/);
});
test('提交失败保留原因，跨进程提交明确失效', async t => {
  let epoch='epoch';
  const client = await serverClient(t,(request,response) => {
    assert.equal(request.method,'POST'); assert.equal(request.url,'/capture/commit?epoch=epoch&captureId=capture');
    json(response,{protocolVersion:2,sessionEpoch:epoch,valid:false,reason:'snapshot_expired'});
  });
  const capture={sessionEpoch:'epoch',captureId:'capture'};
  assert.deepEqual(await client.commitCapture(capture),{valid:false,reason:'snapshot_expired'});
  epoch='next'; assert.deepEqual(await client.commitCapture(capture),{valid:false,reason:'session_changed'});
});
test('HTTP 错误保留代码和重试间隔，旧 APK 明确要求升级', async t => {
  let failed=true;
  const client=await serverClient(t,(_request,response) => failed
    ? json(response,{error:'screenshot_rate_limited',message:'wait',retryAfterMs:100},429)
    : json(response,{protocolVersion:1}));
  await assert.rejects(client.capture(),e=>e instanceof PhoneRequestError && e.code==='screenshot_rate_limited' && e.retryAfterMs===100);
  failed=false; await assert.rejects(client.status(),/升级/);
});
test('状态查询跨进程重启拒绝合并', async t => {
  const client=await serverClient(t,(request,response)=>json(response,{protocolVersion:2,sessionEpoch:request.url}));
  await assert.rejects(client.status(),/进程已重启/);
});
test('日志查询透传行数并校验返回数组', async t => {
  let url='/logs';
  const client=await serverClient(t,(request,response)=>{
    assert.equal(request.method,'GET'); assert.equal(request.url,url);
    json(response,{protocolVersion:2,sessionEpoch:'epoch',logs:['11-20 10:00:00.000 I/Orbit: RPC 服务已监听']});
  });
  assert.deepEqual((await client.logs()).logs,['11-20 10:00:00.000 I/Orbit: RPC 服务已监听']);
  url='/logs?lines=50'; assert.deepEqual((await client.logs(undefined,{lines:50})).logs,['11-20 10:00:00.000 I/Orbit: RPC 服务已监听']);
});
test('日志响应畸形与 503 保留错误语义', async t => {
  let body={protocolVersion:2,sessionEpoch:'epoch',logs:'nope'};
  const client=await serverClient(t,(_request,response)=>{
    if (body.logs==='nope') json(response,body);
    else json(response,body,503);
  });
  await assert.rejects(client.logs(),/日志行数组/);
  body={error:'logcat_unavailable',message:'授权提示'};
  await assert.rejects(client.logs(),e=>e instanceof PhoneRequestError && e.code==='logcat_unavailable');
});
test('采集独立期限覆盖默认超时，取消仍及时结束',async t=>{
  const client=await serverClient(t,(_request,response)=>setTimeout(()=>binary(response,frame()),30),5);
  assert.equal((await client.capture(undefined,1000)).captureId,'capture');
  const controller=new AbortController(); const pending=client.capture(controller.signal,1000); controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
  await assert.rejects(client.capture(),e=>['TimeoutError','AbortError'].includes(e.name));
});
