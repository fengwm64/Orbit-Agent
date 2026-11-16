import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const source = readFileSync(new URL('../src/diagnostics/viewer/model.js', import.meta.url), 'utf8');
const model = runInNewContext(source + '\n({ framesAt, observationOf, entryError })');
const observation = (id: string) => ({kind:'phone_observation', observationId:id, stability:'stable', actionable:true});
const result = (sequence: number, value: object, image = false) => ({sequence,elapsedMs:sequence*100,type:'tool_result',
  result:{content:[{type:'text',text:JSON.stringify(value)},...(image?[{type:'image',imageFile:'images/test.png'}]:[])]}});
test('回放将截图绑定同次观察，后观察失败保持历史图片及原采集时间',()=>{
  const steps=[result(0,observation('before'),true),result(1,{status:'completed',afterObservation:observation('after')},true),
    result(2,{status:'completed',observationError:{code:'capture_failed'}})];
  const frame=model.framesAt(steps,2).image;
  assert.equal(frame.metadata.observationId,'after'); assert.equal(frame.entry.sequence,1);
  assert.equal(model.entryError(steps[2]).code,'capture_failed');
});
test('稳定但提交失败的观察保留原因，缺图不能冒充新截图',()=>{
  const entry=result(0,{...observation('read-only'),actionable:false,actionError:{code:'snapshot_expired'}});
  assert.equal(model.observationOf(entry).stability,'stable'); assert.equal(model.entryError(entry).code,'snapshot_expired');
  assert.equal(model.framesAt([entry],0).image,undefined);
});
