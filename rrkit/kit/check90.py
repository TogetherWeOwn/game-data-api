"""check90.py <logs dir> <saved dir>
Scores the 106 saved conflicts, their no-parent controls and all generated products, by identity.
Exit 0 pass, 1 the head or the test merge misbehaves, 2 the evidence is incomplete or not the pinned one (never a pass)."""
import collections as C, hashlib, json, os, re, sys
MODES=('full','mixed','none'); TREES=('main','prev','head','merge'); STEPS=('match','review','rematch','review 2','rematch 2')
# Games with the same name differ only by a random id, so F1/F2 and O1/O2 count as one.
norm=lambda s:re.sub(r'\b([FO])[12]\b',r'\1',s)
digest=lambda x:hashlib.sha256(json.dumps(x,ensure_ascii=False).encode()).hexdigest()
# Three separate runs of main 3271beaa and 7a904b1e gave exactly these.
SAVED={'main':'170c1291327a32139548e1a961be9207f28d1e0f3d233f9a1ca5b55655995606','prev':'e6de9ceb3f3f1176a945ad94bd744003d29c55ea7ccbf36b555245fb0ec53622','head':'e0f67173452034e20deddea2d21e2187a7ae930e28f6eb783292fd4aab1dfcf4','merge':'ea38f0360612d71087d483da3e756b8b1bbe28595979c5dbc3d442088f102798'}
IDS='da4bf2a2f86e509e75adc9a555ac62e9a57c116a8af08a903b21f1e83e358264'
BASE={
 ('full', 'parent', 'main'):'d4db96d370cd4129a911e7cecc8bcf246f9962ed7b4ff876a01fa6912be8d481',
 ('full', 'noparent', 'main'):'d7a92cda1326302ebe0f124a0d4b537d7554d3460b8db71a57fbb8add3347286',
 ('full', 'parent', 'prev'):'e979604e0df55e5f408118cba8a48c0d34d5a84b351e274e6de1c5f1a3edeeb6',
 ('full', 'noparent', 'prev'):'ac783732ca3cc2b174c635160562c75b8a5b37d6d6c124f77ab073caf4dd6bbc',
 ('mixed', 'parent', 'main'):'a963df4670cdde3260406a629c220d9b550a7851ef118c745726fe32a20b31d9',
 ('mixed', 'noparent', 'main'):'d7a92cda1326302ebe0f124a0d4b537d7554d3460b8db71a57fbb8add3347286',
 ('mixed', 'parent', 'prev'):'9e48df0dcb449c010f5d21b0b1de658d32590e8e9ac37e2d9f6c2e76a9927c8f',
 ('mixed', 'noparent', 'prev'):'ac783732ca3cc2b174c635160562c75b8a5b37d6d6c124f77ab073caf4dd6bbc',
 ('none', 'parent', 'main'):'e0556fbd2c977f76e4d908a87c7e09daab43ad625fa798afa3786bd307024273',
 ('none', 'noparent', 'main'):'f330fb17b9020d7c5f36459d1a89a0fad2f72b29d9b165a46d7b2fea7d78132b',
 ('none', 'parent', 'prev'):'8b7f649c300a85a8e5e585b39ab531be362cd0da6109f170691f1ecb7f2790a9',
 ('none', 'noparent', 'prev'):'49f5dd083adf193e9f2e9d54e0387d0c4691d18e2d6663b15b1862ba8d902a49',
}
faults,evidence=C.OrderedDict(),C.OrderedDict()
def fail(to,gate,text): to.setdefault(gate,[]).append(text)
def finish():
    for kind,to in (('EVIDENCE',evidence),('GATE',faults)):
        for g,xs in to.items():
            print(f'{kind} {g}: {len(xs)}')
            for x in xs[:4]: print('    ',x)
    code=2 if evidence else 1 if faults else 0
    print('RESULT',('PASS','FAIL','INVALID')[code]); sys.exit(code)
def read(path,parts):
    if not os.path.exists(path): fail(evidence,'missing file',path); return []
    out=[]
    for l in open(path,encoding='utf-8'):
        r=l.rstrip('\n').split('|',parts)
        try:
            if r[1] in('row','r90'): out.append((r[3],json.loads(r[parts])))
        except (IndexError,ValueError): fail(evidence,'unreadable row',path+': '+l[:60])
    return out
logs,saved=sys.argv[1:3]
# 1. The saved failures are the ones that were published.
O={}
for t in TREES:
    p=f'{saved}/fuzzp-{t}.txt'; O[t]=[x for _,xs in read(p,5) for x in xs]
    if os.path.exists(p) and hashlib.sha256(open(p,'rb').read()).hexdigest()!=SAVED[t]: fail(evidence,'saved baseline changed',p)
if evidence: finish()
old=O['head']
fails=[i for i,(h,m) in enumerate(zip(old,O['main'])) if h[4][2]=='wrong' and m[3][2]=='-']
ident=lambda i:(old[i][0],old[i][1],old[i][2])
names=sorted({ident(i) for i in fails})
if (len(old),len(fails),len(names),digest(names))!=(4000,157,106,IDS): fail(evidence,'saved failures are not the 106',f'{len(old)} rows, {len(fails)} failing, {len(names)} products')
# The controls are generated after the 4,000 products, so their opaque page numbers are exactly 4,000 higher.
page=lambda slug,s:slug if s=='parent' else re.sub(r'^opaque-(\d+)$',lambda x:f'opaque-{int(x[1])+4000}',slug)
# 2. Every run has all 4,000 products, in order, with five steps each.
N={}
for m in MODES:
    for t in TREES:
        got={'parent':[],'noparent':[]}
        for s,xs in read(f'{logs}/re{m}-{t}.txt',4): got.setdefault(s,[]).extend(xs)
        for s,rs in got.items():
            w=f'{m} {s} {t}'; N[m,s,t]=rs
            if s not in('parent','noparent'): fail(evidence,'unknown set',w); continue
            if len(rs)!=len(old): fail(evidence,'missing or extra products',f'{w}: {len(rs)} of {len(old)}'); continue
            for i,(r,o) in enumerate(zip(rs,old)):
                if r[:5]!=[i,o[0],o[1] if s=='parent' else '',o[2],page(o[8],s)]: fail(evidence,'identity mismatch',f'{w} row {i}: {r[:5]}')
                elif [len(r[5]),len(r[6]),len(r[7])]!=[5,5,5]: fail(evidence,'missing step',f'{w} row {i}')
                elif any((l=='-')!=(j=='none') for l,j in zip(r[5],r[6])): fail(evidence,'link and score disagree',f'{w} row {i}: {r[5]} {r[6]}')
if evidence: finish()
# 3. Main and the old head repeat the saved links and the pinned results.
flat=lambda rs:[r[:5]+[[norm(x) for x in r[5]],r[6],[norm(x) for x in r[7]]] for r in rs]
for a,b in (('main','main'),('prev','head')):
    for i,(r,o) in enumerate(zip(N['mixed','parent',a],O[b])):
        if [norm(x) for x in r[5][:3]]!=[norm(x) for x in o[3]]: fail(evidence,'replay differs from the saved links',f'{a} row {i} {r[1]}: {r[5][:3]} saved {o[3]}')
for (m,s,t),d in BASE.items():
    if digest(flat(N[m,s,t]))!=d: fail(evidence,'pinned baseline differs',f'{m} {s} {t}')
if evidence: finish()
print('evidence complete: 24 sets of 4000 rows, 157 failing rows, 106 products, saved and pinned baselines equal')
# 4. Behaviour of the head and the test merge.
P=lambda i:f'{old[i][0]!r} parent {old[i][1]} page {old[i][8]}'
for m in MODES:
    for t in ('head','merge'):
        rs,cs=N[m,'parent',t],N[m,'noparent',t]
        for i in fails:
            for k,step in enumerate(STEPS):
                if rs[i][5][k]!='-': fail(faults,'106 link',f'{m} {t} {step}: {P(i)} -> {rs[i][5][k]}')
                if rs[i][7][k]: fail(faults,'106 review',f'{m} {t} {step}: {P(i)} -> {rs[i][7][k]}')
            # The old head linked the game that the title names. Without the parent that link is right.
            if norm(cs[i][5][4])!=norm(old[i][3][2]): fail(faults,'106 control lost',f'{m} {t}: {P(i)} without parent -> {cs[i][5][4]}, want {old[i][3][2]}')
        for i,(c,p,x) in enumerate(zip(cs,N[m,'noparent','prev'],N[m,'noparent','main'])):
            for k,step in enumerate(STEPS):
                if c[6][k]!='ok' and 'ok' in(p[6][k],x[6][k]): fail(faults,'no-parent link lost',f'{m} {t} {step}: {c[1]!r} page {c[4]} -> {c[5][k]}')
        for s in('parent','noparent'):
            for h,x in zip(N[m,s,t],N[m,s,'main']):
                for k,step in enumerate(STEPS):
                    if h[6][k].startswith('wrong') and norm(h[5][k])!=norm(x[5][k]): fail(faults,'new wrong link',f'{m} {s} {t} {step}: {h[1]!r} parent {h[2]} -> {h[5][k]}, main {x[5][k]}')
        n=lambda k,v:len({ident(i) for i in fails if any(N[m,k,t][i][v])})
        print(f'{m:5} {t:5} 106: linked {len({ident(i) for i in fails if set(rs[i][5])!={"-"}})}, reviewed {n("parent",7)}, right without parent {len({ident(i) for i in fails if norm(cs[i][5][4])==norm(old[i][3][2])})}')
    for s in('parent','noparent'):
        for a,b in zip(flat(N[m,s,'head']),flat(N[m,s,'merge'])):
            if a!=b: fail(faults,'head and merge differ',f'{m} {s}: {a[1]!r} parent {a[2]} {a[5]} {b[5]}')
        u=lambda f:len({(h[1],h[2],h[3]) for h,x in zip(N[m,s,'head'],N[m,s,'main']) if f(h[6][4],x[6][4])})
        print(f'{m:5} {s:8} head: right {u(lambda h,x:h=="ok")} (main {u(lambda h,x:x=="ok")}), right on main and lost {u(lambda h,x:x=="ok"!=h)} (for a person to judge)')
finish()
