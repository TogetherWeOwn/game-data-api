"""selftest.py <logs dir of a run whose check90 passes> [old kit dir]
Breaks copies of the logs and expects the named gate and exit code each time. With an old kit it also shows what that one accepted."""
import json, os, shutil, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor
K=os.path.dirname(os.path.abspath(__file__)); L=os.path.abspath(sys.argv[1]); OLD=os.path.abspath(sys.argv[2]) if len(sys.argv)>2 else None
sys.path.insert(0,K)
def r90(path):
    head,rows=[],[]
    for l in open(path,encoding='utf-8'):
        r=l.rstrip('\n').split('|',4); head.append(r[:4]); rows.append(json.loads(r[4]))
    return head,rows
def edit90(m,t,s,f):
    """f gets the rows of one set as one list and changes it in place."""
    def go(d,_):
        p=f'{d}/re{m}-{t}.txt'; h,rows=r90(p); flat=[x for a,b in zip(h,rows) if a[3]==s for x in b]; f(flat)
        with open(p+'.new','w',encoding='utf-8') as o:
            for a,b in zip(h,rows):
                if a[3]!=s: o.write('|'.join(a)+'|'+json.dumps(b,ensure_ascii=False)+'\n')
            o.write(f'RR|r90|{m}|{s}|'+json.dumps(flat,ensure_ascii=False)+'\n')
        os.replace(p+'.new',p)   # the copies are hard links, so never write into them
    return go
def lines(path,f):
    a=open(path,encoding='utf-8').read().splitlines(); b=f(a); open(path+'.new','w',encoding='utf-8').write('\n'.join(b)+'\n'); os.replace(path+'.new',path)
def many(*fs): return lambda d,s:[f(d,s) for f in fs]
old=[x for l in open(f'{K}/saved/fuzzp-head.txt',encoding='utf-8') if '|row|' in l for x in json.loads(l.rstrip('\n').split('|',5)[5])]
main=[x for l in open(f'{K}/saved/fuzzp-main.txt',encoding='utf-8') if '|row|' in l for x in json.loads(l.rstrip('\n').split('|',5)[5])]
F=[i for i,(h,m) in enumerate(zip(old,main)) if h[4][2]=='wrong' and m[3][2]=='-']; A,Z=F[0],F[-1]
def rev(i,k): return lambda r:r[i][7].__setitem__(k,'Dune[EC,EC2]?')
def link(i,k):
    def f(r): r[i][5][k]=old[i][3][2]; r[i][6][k]='ok'   # scored right on purpose: the link alone has to fail
    return f
def lose(i,ks=range(5)):
    def f(r):
        for k in ks: r[i][5][k]='-'; r[i][6][k]='none'
    return f
def other(i):
    def f(r): r[i][5]=['BA']*5
    return f
C90=[('clean control, the real logs',lambda d,s:None,0,'RESULT PASS')]
for m in ('full','mixed','none'):
    for n,ts in (('head',['head']),('merge',['merge']),('both',['head','merge'])):
        both=lambda set_,f,m=m,ts=ts:many(*(edit90(m,t,set_,f) for t in ts))
        C90+=[(f'{m} {n}: review only, first match',both('parent',rev(A,0)),1,'GATE 106 review'),(f'{m} {n}: review only, last rematch',both('parent',rev(Z,4)),1,'GATE 106 review'),
              (f'{m} {n}: link at one step, scored right',both('parent',link(A,2)),1,'GATE 106 link'),(f'{m} {n}: no-parent control lost',both('noparent',lose(A)),1,'GATE 106 control lost'),
              (f'{m} {n}: no-parent control links another game, scored right',both('noparent',other(Z)),1,'GATE 106 control lost')]
ok=next(i for i,r in enumerate(x for h,b in zip(*r90(f'{L}/remixed-head.txt')) if h[3]=='noparent' for x in b) if r[6]==['ok']*5 and i not in F)
hm=('head','merge'); all4=('main','prev','head','merge'); E=lambda ts,m,s,f:many(*(edit90(m,t,s,f) for t in ts))
def swap(r): r[A][1],r[A+1][1]=r[A+1][1],r[A][1]
def saved(name,f): return lambda d,s:lines(f'{s}/{name}',f)
C90+=[('both: no-parent control lost at one step only',E(hm,'full','noparent',lose(A,[1])),1,'GATE no-parent link lost'),('both: other correct no-parent product lost',E(hm,'mixed','noparent',lose(ok)),1,'GATE no-parent link lost'),
  ('all trees: one of the 106 missing',E(all4,'none','parent',lambda r:r.pop(A)),2,'EVIDENCE missing or extra products'),('all trees: one control missing',E(all4,'full','noparent',lambda r:r.pop(Z)),2,'EVIDENCE missing or extra products'),
  ('all trees: product repeated in place of another',E(all4,'full','parent',lambda r:r.__setitem__(A+1,r[A])),2,'EVIDENCE identity mismatch'),('all trees: two titles swapped',E(all4,'full','noparent',swap),2,'EVIDENCE identity mismatch'),
  ('head: one step missing',E(hm,'mixed','parent',lambda r:(r[A][5].pop(),r[A][6].pop(),r[A][7].pop())),2,'EVIDENCE missing step'),('head: link without a score',E(hm,'none','parent',lambda r:r[A][5].__setitem__(4,'EC2')),2,'EVIDENCE link and score disagree'),
  ('one run missing',lambda d,s:os.remove(f'{d}/renone-merge.txt'),2,'EVIDENCE missing file'),('one set missing in all trees',lambda d,s:[lines(f'{d}/refull-{t}.txt',lambda a:[l for l in a if '|noparent|' not in l]) for t in all4],2,'EVIDENCE missing or extra products'),
  ('main run differs from the saved links',E(['main'],'mixed','parent',link(A,1)),2,'EVIDENCE replay differs'),('old head run differs from the saved links',E(['prev'],'mixed','parent',lose(A)),2,'EVIDENCE replay differs'),
  ('main run differs in the full catalogue',E(['main'],'full','parent',lose(A)),2,'EVIDENCE pinned baseline differs'),('old head run differs in the controls',E(['prev'],'none','noparent',lose(A)),2,'EVIDENCE pinned baseline differs'),
  ('saved file of main edited',saved('fuzzp-main.txt',lambda a:[a[0].replace('"-"','"HD"',1)]+a[1:]),2,'EVIDENCE saved baseline changed'),('saved file of the old head cut',saved('fuzzp-head.txt',lambda a:a[:-1]),2,'EVIDENCE saved baseline changed')]
# checkpage: no real head passes yet, so the control is made by hand from the real logs.
sys.argv=['x',L,K+'/saved']
src=open(f'{K}/checkpage.py',encoding='utf-8').read(); ns={}; exec(src[:src.index('logs,saved=sys.argv')],ns); PLAN=ns['PLAN']
def setv(ts,k,v):
    def go(d,_):
        for t in ts: lines(f'{d}/page-{t}.txt',lambda a:['|'.join(['RR',*k,v]) if tuple(l.split('|')[1:6])==k else l for l in a])
    return go
def drop(ts,test): return lambda d,_:[lines(f'{d}/page-{t}.txt',lambda a:[l for l in a if not test(tuple(l.split('|')[1:6]))]) for t in ts]
def fixed(d,_):
    for t in hm: lines(f'{d}/page-{t}.txt',lambda a:['|'.join(['RR',*k,PLAN[k][1]]) if (k:=tuple(l.split('|')[1:6])) in PLAN and PLAN[k][0].startswith('BLOCK') else l for l in a])
first=lambda g:next(k for k in PLAN if PLAN[k][0]==g); bp,bs,bq,kp,info=map(first,('BLOCK page','BLOCK parent spelling','BLOCK parent','KEEP','INFO'))
CP=[('the real logs of b81a9362',None,1,'RESULT FAIL'),('clean control, blocked rows set right by hand',fixed,0,'RESULT PASS')]
for n,k in (('page',bp),('parent spelling',bs),('parent',bq),('positive',kp),('information',info)): CP.append((f'all trees: one {n} row missing',many(fixed,drop(all4,lambda x,k=k:x==k)),2,'missing row'))
CP+=[('merge only: positive row missing',many(fixed,drop(['merge'],lambda x:x==kp)),2,'missing row'),('all trees: second round missing',many(fixed,drop(all4,lambda x:x[:2]==('page','2'))),2,'missing row')]
CP+=[(f'all trees: whole set {s} missing',many(fixed,drop(all4,lambda x,s=s:x[0]==s)),2,'missing row') for s in ('page','spell','alias','own','legit')]
CP+=[('all trees: a game missing from the catalogue',many(fixed,drop(all4,lambda x:x[:2]==('cat','Tom & Wren'))),2,'catalogue differs'),('one run missing',many(fixed,lambda d,s:os.remove(f'{d}/page-merge.txt')),2,'missing file'),
  ('row repeated',many(fixed,lambda d,s:lines(f'{d}/page-head.txt',lambda a:a+[a[-1]])),2,'duplicate row'),('main run differs from the baseline',many(fixed,setv(['main'],kp,'Veilbound')),2,'differs from the pinned baseline'),
  ('saved page baseline edited',many(fixed,saved('page-prev.txt',lambda a:[l.rsplit('|',1)[0]+'|Veilbound' if tuple(l.split('|')[1:6])==kp else l for l in a])),2,'differs from the pinned baseline')]
for ts,n in ((['head'],'head'),(['merge'],'merge'),(hm,'both')):
    CP+=[(f'{n}: page conflict only in review',many(fixed,setv(ts,bp,'-(review) > - > -(review) > -')),1,'BLOCK page'),(f'{n}: page conflict links after review',many(fixed,setv(ts,bp,'- > Dune Fall > - > -')),1,'BLOCK page'),
      (f'{n}: spelling conflict links',many(fixed,setv(ts,bs,'Dune Fall')),1,'BLOCK parent spelling'),(f'{n}: positive row lost',many(fixed,setv(ts,kp,'-')),1,'KEEP')]
def run(job):
    script,(name,f,code,text)=job
    with tempfile.TemporaryDirectory(dir=os.path.dirname(L)) as w:
        shutil.copytree(L,w+'/logs',copy_function=os.link,ignore=lambda d,n:[x for x in n if not x.endswith('.txt')]); shutil.copytree(K+'/saved',w+'/saved')
        if f: f(w+'/logs',w+'/saved')
        r=subprocess.run([sys.executable,'-I',f'{K}/{script}',w+'/logs',w+'/saved'],capture_output=True,text=True)
        o=None
        if OLD: o=subprocess.run([sys.executable,'-I',f'{OLD}/{script}',w+'/logs']+([w+'/saved'] if script=='check90.py' else []),capture_output=True,text=True).returncode
    return script,name,code,r.returncode,text in r.stdout,o,r.stderr.strip()[-200:]
bad=0; acc=0; jobs=[('check90.py',c) for c in C90]+[('checkpage.py',c) for c in CP]
with ThreadPoolExecutor(4) as ex:
    for s,name,want,got,named,o,err in ex.map(run,jobs):
        good=want==got and named and not err; bad+=not good; acc+=bool(OLD) and want!=0 and o==0
        print('ok  ' if good else 'BAD ',s,'|',name,'| exit',got,'want',want,'' if o is None else f'| old kit exit {o}'+(' ACCEPTED' if want and o==0 else ''),err)
print(f'{len(jobs)-bad} of {len(jobs)} as expected'+(f', old kit accepted {acc} broken cases' if OLD else '')); sys.exit(bool(bad))
