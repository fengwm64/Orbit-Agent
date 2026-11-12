#!/usr/bin/env python3
"""VenusBench-GD mobile zh: 720P PNG -> Responses, point-in-box for five positive grounding categories.

Run: python3 benchmark/scripts/Grounding.py [--limit N] [--workers 4]
Incremental JSONL checkpoints allow interruption and resume. No third-party packages.
Requires macOS `sips` and backend/.env (or BASE_URL/API_KEY environment variables).
"""
import argparse, base64, concurrent.futures, hashlib, json, math, os, re, statistics, struct, subprocess, threading, time, urllib.error, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / 'benchmark/Grounding/real_world_mobile/VenusBench-GD'
OUT = None
CATEGORIES = ['element_grounding','visual_grounding','spatial_grounding','reason_grounding','functional_grounding']
MODEL = None
EFFORT = None
DETAIL = None
PROMPT = '''你是手机界面定位助手。只根据图片判断任务目标。图片左上角为坐标原点，宽 {w} 像素、高 {h} 像素。目标存在时返回其可点击区域中心点，像素坐标必须在图片范围内；目标不存在或指令与图片不符时拒绝。只输出一个 JSON 对象，格式为 {{"x":数字,"y":数字}} 或 {{"refuse":true}}。\n任务：{instruction}'''
lock=threading.Lock(); image_locks={}
GUI_PROMPT = '''你是手机界面定位助手。只根据图片判断任务目标。图片左上角为原点，横纵坐标各自使用 0 到 1000 的相对坐标，右下角为 (1000, 1000)。目标存在时返回可点击区域中心点，只输出 JSON 对象 {{"x":数字,"y":数字}}；目标不存在或指令与图片不符时输出 {{"refuse":true}}。\n任务：{instruction}'''

def env():
    values={}
    for line in (ROOT/'backend/.env').read_text().splitlines():
        line=line.strip()
        if not line or line.startswith('#') or '=' not in line: continue
        k,v=line.split('=',1); v=v.strip()
        if len(v)>1 and v[0]==v[-1] and v[0] in "\"'": v=v[1:-1]
        values[k.strip()]=v
    return os.environ.get('BASE_URL',values.get('BASE_URL')),os.environ.get('API_KEY',values.get('API_KEY'))

def cases():
    meta=json.loads((DATA/'meta.json').read_text()); zh={x['img_filename'] for x in meta if x.get('platform')=='mobile' and x.get('language')=='zh'}
    result=[]
    for cat in CATEGORIES:
        for idx,row in enumerate(json.loads((DATA/'instruction'/f'{cat}.json').read_text())):
            if row['img_filename'] not in zh:continue
            if not row.get('instruction_zh'):raise ValueError(f'missing Chinese instruction: {cat}:{idx}')
            if not isinstance(row.get('bbox'),list) or len(row['bbox'])!=4:raise ValueError(f'bad bbox: {cat}:{idx}')
            result.append({'id':f'{cat}:{idx}',**row})
    return result

def image(path):
    source=DATA/'images'/path
    if not source.is_file():raise FileNotFoundError(source)
    digest=hashlib.sha256(path.encode()).hexdigest(); target=OUT/'image-cache'/f'{digest}.png'
    with lock: ilock=image_locks.setdefault(digest,threading.Lock())
    with ilock:
        size=subprocess.run(['sips','-g','pixelWidth','-g','pixelHeight',str(source)],capture_output=True,text=True,check=True).stdout
        sw=int(re.search(r'pixelWidth:\s*(\d+)',size).group(1)); sh=int(re.search(r'pixelHeight:\s*(\d+)',size).group(1))
        scale=min(1,1280/max(sw,sh),math.sqrt(921600/(sw*sh)));w=max(1,math.floor(sw*scale));h=max(1,math.floor(sh*scale))
        if not target.exists():
            target.parent.mkdir(parents=True,exist_ok=True);tmp=target.with_name(digest+'.tmp.png')
            subprocess.run(['sips','-z',str(h),str(w),'-s','format','png',str(source),'--out',str(tmp)],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,check=True);tmp.replace(target)
        b=target.read_bytes()
        if b[:8]!=b'\x89PNG\r\n\x1a\n' or struct.unpack('>II',b[16:24])!=(w,h):raise ValueError('invalid processed image')
        return b,sw,sh,w,h

def evaluate(row,base,key,timeout):
    started=time.monotonic();out={'id':row['id'],'category':row['category'],'img_filename':row['img_filename'],'bbox':row.get('bbox')}
    try:
        b,sw,sh,w,h=image(row['img_filename']);out.update(screen=[sw,sh],image=[w,h], image_prepare_seconds=round(time.monotonic()-started,3))
        body={'model':MODEL,'input':[{'role':'user','content':[{'type':'input_text','text':PROMPT.format(w=w,h=h,instruction=row['instruction_zh'])},{'type':'input_image','image_url':'data:image/png;base64,'+base64.b64encode(b).decode(),'detail':DETAIL}]}], 'max_output_tokens':MAX_OUTPUT_TOKENS,'reasoning':{'effort':EFFORT}}
        endpoint='/responses'
        if MODEL == 'GUI-Owl-1.5-8B-Instruct':
            body={'model':MODEL,'messages':[{'role':'user','content':[{'type':'text','text':GUI_PROMPT.format(instruction=row['instruction_zh'])},{'type':'image_url','image_url':{'url':'data:image/png;base64,'+base64.b64encode(b).decode(),'detail':DETAIL}}]}], 'max_tokens':MAX_OUTPUT_TOKENS}
            endpoint='/chat/completions'
        elif MODEL == 'glm-5.3-flash':
            body={'model':MODEL,'messages':[{'role':'user','content':[{'type':'text','text':PROMPT.format(w=w,h=h,instruction=row['instruction_zh'])},{'type':'image_url','image_url':{'url':'data:image/png;base64,'+base64.b64encode(b).decode(),'detail':DETAIL}}]}], 'max_tokens':MAX_OUTPUT_TOKENS,'reasoning_effort':EFFORT}
            endpoint='/chat/completions'
        req=urllib.request.Request(base.rstrip('/')+endpoint,json.dumps(body).encode(),headers={'Authorization':'Bearer '+key,'Content-Type':'application/json','User-Agent':'node'})
        request_started=time.monotonic()
        try:
            with urllib.request.urlopen(req,timeout=timeout) as resp: data=json.load(resp)
        finally:
            out['api_seconds']=round(time.monotonic()-request_started,3)
        text=(data['choices'][0]['message'].get('content') or '') if endpoint == '/chat/completions' else ''.join(c.get('text','') for item in data.get('output',[]) if item.get('type')=='message' for c in item.get('content',[]) if c.get('type')=='output_text');out['response']=text;out['usage']=data.get('usage');out['response_status']=data.get('status')
        try:
            match=re.search(r'\{[^{}]*\}',text); pred=json.loads(match.group(0)) if match else None
            if not isinstance(pred,dict):raise ValueError('missing JSON object')
            if pred.get('refuse') is True:out.update(result='refusal',correct=row['category']=='refusal_grounding')
            else:
                x,y=pred.get('x'),pred.get('y')
                if MODEL == 'GUI-Owl-1.5-8B-Instruct':
                    if isinstance(x,list) and len(x)==2 and y is None:x,y=x
                    if any(isinstance(v,bool) or not isinstance(v,(int,float)) or not math.isfinite(v) or not 0<=v<=1000 for v in (x,y)):raise ValueError('invalid normalized coordinate')
                    out['normalized_point']=[x,y];x=x*w/1000;y=y*h/1000
                if isinstance(x,bool) or isinstance(y,bool) or not isinstance(x,(int,float)) or not isinstance(y,(int,float)) or not math.isfinite(x) or not math.isfinite(y) or not ((0<=x<=w and 0<=y<=h) if MODEL == 'GUI-Owl-1.5-8B-Instruct' else (0<=x<w and 0<=y<h)):raise ValueError('invalid coordinate')
                ox=x*sw/w;oy=y*sh/h;box=row.get('bbox');out.update(result='point',point=[x,y],original_point=[ox,oy],correct=bool(box and box[0]<=ox<=box[2] and box[1]<=oy<=box[3]))
        except (ValueError,TypeError,json.JSONDecodeError) as e:out.update(result='invalid',correct=False,error=str(e))
    except urllib.error.HTTPError as e:out.update(result='error',correct=False,error=f'HTTP {e.code}: '+e.read(500).decode(errors='replace'))
    except Exception as e:out.update(result='error',correct=False,error=f'{type(e).__name__}: {e}')
    out['duration_seconds']=round(time.monotonic()-started,2);return out

def main():
    global MODEL,OUT,EFFORT,DETAIL,MAX_OUTPUT_TOKENS
    parser=argparse.ArgumentParser();parser.add_argument('--model',choices=['gpt-6-luna','deepseek-flash','mimo-v2.6-flash','LongCat-2.5','GUI-Owl-1.5-8B-Instruct','glm-5.3-flash'],default='gpt-6-luna');parser.add_argument('--effort',choices=['none','minimal','low','medium','high','max'],default='medium');parser.add_argument('--detail',choices=['original','high'],default='original');parser.add_argument('--output',type=Path);parser.add_argument('--limit',type=int);parser.add_argument('--workers',type=int,default=4);parser.add_argument('--timeout',type=int,default=75);parser.add_argument('--max-output-tokens',type=int,default=4096);parser.add_argument('--retry-errors',action='store_true');args=parser.parse_args()
    MODEL=args.model;EFFORT=args.effort;DETAIL=args.detail;MAX_OUTPUT_TOKENS=args.max_output_tokens;OUT=args.output or ROOT / 'benchmark/results' / f'VenusBench-GD-mobile-zh-{MODEL}-720p-{DETAIL}-{EFFORT}'
    if MODEL == 'GUI-Owl-1.5-8B-Instruct' and (DETAIL != 'high' or EFFORT != 'none'):parser.error('GUI-Owl requires --detail high --effort none')
    if args.workers<1 or args.workers>16 or (args.limit is not None and args.limit<1):parser.error('invalid workers or limit')
    base,key=env()
    if not base or not key:raise SystemExit('BASE_URL/API_KEY missing')
    rows=cases();OUT.mkdir(parents=True,exist_ok=True); log=OUT/'results.jsonl';done={}
    if log.exists():
        for line in log.read_text().splitlines():
            if line.strip():
                entry=json.loads(line);done[entry['id']]=entry
    pending=[r for r in rows if r['id'] not in done or (args.retry_errors and done[r['id']]['result']=='error')]
    if args.limit:pending=pending[:args.limit]
    print(f'total={len(rows)} finished={len(done)} pending_this_run={len(pending)} workers={args.workers}',flush=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool,log.open('a',encoding='utf8') as f:
        iterator=iter(pending); futures={}
        def schedule():
            try: row=next(iterator)
            except StopIteration: return False
            futures[pool.submit(evaluate,row,base,key,args.timeout)]=row
            return True
        for _ in range(args.workers): schedule()
        i=0; consecutive_errors=0; circuit_open=False
        while futures:
            completed,_=concurrent.futures.wait(futures,return_when=concurrent.futures.FIRST_COMPLETED)
            for future in completed:
                futures.pop(future);result=future.result();f.write(json.dumps(result,ensure_ascii=False)+'\n');f.flush();done[result['id']]=result;i+=1
                print(f"{i}/{len(pending)} {result['id']} {result['result']} correct={result['correct']} {result['duration_seconds']}s",flush=True)
                consecutive_errors = consecutive_errors + 1 if result['result']=='error' else 0
                if consecutive_errors >= 12 and not circuit_open:
                    circuit_open=True
                    print('stopping: 12 consecutive API errors; rerun with --retry-errors when service recovers',flush=True)
                if not circuit_open: schedule()
    summaries={}
    for cat in CATEGORIES:
        allrows=[r for r in rows if r['category']==cat]; completed=[done[r['id']] for r in allrows if r['id'] in done];valid=[x for x in completed if x['result'] not in ('error','invalid')]
        summaries[cat]={'total':len(allrows),'completed':len(completed),'valid':len(valid),'correct':sum(x['correct'] for x in completed),'errors':sum(x['result']=='error' for x in completed),'invalid':sum(x['result']=='invalid' for x in completed),'accuracy_including_failures':sum(x['correct'] for x in completed)/len(completed) if completed else None}
    timings={}
    for metric in ('image_prepare_seconds','api_seconds','duration_seconds'):
        values=sorted(x[metric] for x in done.values() if metric in x)
        timings[metric]={'n':len(values),'mean':statistics.mean(values) if values else None,'p50':statistics.median(values) if values else None,'p95':values[math.ceil(.95*len(values))-1] if values else None}
    summary={'circuit_open':circuit_open,'timings_seconds':timings,'reasoning_effort':EFFORT,'detail':DETAIL,'max_output_tokens':MAX_OUTPUT_TOKENS,'model':MODEL,'subset':'mobile metadata language=zh; Chinese instructions','image_policy':f'PNG max edge 1280, max pixels 921600, no upscaling, detail {DETAIL}','total':len(rows),'completed':len(done),'categories':summaries}
    (OUT/'summary.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2)+'\n');print(json.dumps(summary,ensure_ascii=False,indent=2))
if __name__=='__main__':main()
