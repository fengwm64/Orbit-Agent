import json,math,statistics,collections
from functools import lru_cache
from pathlib import Path
base=str(Path(__file__).resolve().parent)+'/'
gt=json.load(open(base+'ground-truth.json'))['images'];lookup={x['file']:x for x in gt}
data=json.load(open(base+'results.json'));out=collections.defaultdict(list);bad=collections.Counter();calls=collections.Counter();shape=collections.defaultdict(list);wireerrors=0
for r in data:
 key=(r['model'],r['size']); calls[key]+=1
 try:
  if r['status']!='completed': raise ValueError('status='+r['status'])
  text=r['answers'][-1];start=text.index('{');p=json.JSONDecoder().raw_decode(text[start:])[0]['points'];
  if len(p)!=10:raise ValueError('point_count='+str(len(p)))
  actual=[(float(o['x']),float(o['y'])) for o in p];g=lookup[f"{r['size']}-{r['batch']}.png"];expected=g['points'];w,h=g['width'],g['height']
  @lru_cache(None)
  def f(i,mask):
   if i==10:return (0,())
   return min((math.hypot(actual[j][0]-expected[i]['x'],actual[j][1]-expected[i]['y'])+f(i+1,mask|(1<<j))[0],(j,)+f(i+1,mask|(1<<j))[1]) for j in range(10) if not (mask>>j)&1)
  _,order=f(0,0)
  for i,j in enumerate(order):
   dx=actual[j][0]-expected[i]['x'];dy=actual[j][1]-expected[i]['y'];distance=math.hypot(dx*1080/w,dy*2408/h);out[key].append(distance);shape[(r['model'],r['size'],expected[i]['shape'])].append(distance)
 except Exception as e:bad[(key,str(e)[:35])]+=1
 wireerrors+=sum(q.get('sha256')!=r.get('originalHash') for q in r.get('wire',[]))
for k in sorted(calls):
 v=out[k]
 print(k,'calls',calls[k],'accepted',len(v)//10,'n',len(v),'screen_mean',round(statistics.mean(v),2) if v else '-', 'screen_sd',round(statistics.stdev(v),2) if len(v)>1 else '-', 'max',round(max(v),2) if v else '-', 'invalid',sum(n for (kk,_),n in bad.items() if kk==k))
print('invalid_reasons',dict(bad),'wire_mismatches',wireerrors)
