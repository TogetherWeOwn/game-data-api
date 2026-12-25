"""checkpage.py <logs dir> <saved dir>
Page conflicts, parent spellings and the genuine releases next to them. The table below lists every row that has to be there.
Exit 0 pass, 1 the head or the test merge misbehaves, 2 the evidence is incomplete or not the pinned one (never a pass)."""
import collections as C, os, re, sys
TREES=('main','prev','head','merge'); EU,JP,D,V,W='Dune Fall (EU)','Dune Fall 豪華版','Dune Fall','Veilbound','Veilbound: Warden Edition'
CV,CR,OP='Cinder Vale','Cinder Vale Remastered','opaque-product'
PLAN={}  # (set, round or state, title, page, parent) -> (group, wanted result)
def add(group,want,*key):
    assert key not in PLAN,key
    PLAN[key]=(group,want)
for r in '12':
    for t in (EU,JP):
        for s in ('veilbound','veilbound-eu','veilbound-warden-edition','cinder-vale','cinder-vale-remastered'): add('BLOCK page','-','page',r,t,s,'')
        for s in (OP,'dune-fall','dune-fall-eu','dune-fall-deluxe-edition','not-in-catalogue'): add('KEEP',D,'page',r,t,s,'')
        add('INFO',None,'page',r,t,'dune-fall-veilbound','')
    for t in (D,'Dune Fall Deluxe Edition','DUNE FALL™','Dune Fall - Steam Key'):
        for s in (OP,'dune-fall','dune-fall-eu','dune-fall-deluxe-edition','veilbound','veilbound-eu','veilbound-warden-edition','cinder-vale','cinder-vale-remastered','dune-fall-veilbound','not-in-catalogue'): add('INFO',None,'page',r,t,s,'')
add('BLOCK page','-','page','0',EU,'veilbound','veilbound')
for t,s,p,g in ((CR,'cinder-vale','',CR),('Cinder Vale (EU)','cinder-vale','',CV),(CR+' (EU)','cinder-vale','cinder-vale',CR),(W+' (EU)','veilbound','',W),(W+' (EU)','veilbound-warden-edition','veilbound',W),
    ('Cinder Vale Deluxe Edition','cinder-vale-deluxe-edition','cinder-vale',CV),(EU,'dune-fall','veilbound',D),('Dune Fall + Veilbound','veilbound','','Dune Fall + Veilbound')): add('KEEP',g,'page','0',t,s,p)
for t,s,p in (('Cinder Vale (EU)','cinder-vale-remastered',''),(CV,'cinder-vale-remastered',''),('Veilbound (EU)','veilbound-warden-edition',''),(EU,'veilbound','dune-fall'),(EU,'cinder-vale','dune-fall'),(D,'veilbound','dune-fall'),
    ('Dune Fall + Veilbound','dune-fall-veilbound',''),('Kelm','opaque',''),('Kelm','dune-fall',''),('Kelm (EU)','dune-fall','')): add('INFO',None,'page','0',t,s,p)
for p in ('veilbound','veilbound-warden-edition','tom-wren','iron-quay-iv','moss-harbor-tides-of-ash','briars-saga','kelm','stone-7','the-low-road','cinder-vale'): add('BLOCK parent','-','spell','0',EU,OP,p)
for p in ('tom-and-wren','ecluse-nord'): add('BLOCK parent spelling','-','spell','0',EU,OP,p)
add('KEEP',D,'spell','0',EU,OP,'nobody-knows')
OTHER=('iron-quay-4','moss-harbor','briar-s-saga','low-road','veilbound-deluxe-edition','veilbound-standard-edition','veilbound-eu','dune-fall-veilbound','rue-ecluse','ecluse')
for p in OTHER: add('INFO',None,'spell','0',EU,OP,p)
for p in ('veilbound','veilbound-warden-edition','tom-wren','iron-quay-iv','moss-harbor-tides-of-ash','briars-saga','kelm','stone-7','the-low-road','cinder-vale','tom-and-wren','ecluse-nord','nobody-knows',*OTHER): add('INFO',None,'spell','0',D,OP,p)
for p in ('ecluse-nord','tom-and-wren','iron-quay-4'):
    for st in ('no alias','alias','alias removed'):
        if st=='alias': add('BLOCK parent','-','alias',st,EU,OP,p)
        elif p=='iron-quay-4': add('INFO',None,'alias',st,EU,OP,p)
        else: add('BLOCK parent spelling','-','alias',st,EU,OP,p)
for t,s in (('Tom & Wren','tom-and-wren'),('Tom & Wren (EU)','tom-and-wren'),('Tom & Wren','tom-wren'),(D,'dune-fall'),(EU,'dune-fall-eu'),('Écluse Nord','ecluse-nord'),('Iron Quay IV','iron-quay-4')): add('INFO',None,'own','0',t,s,'veilbound')
for t,p,g in ((V,'veilbound',V),('Veilbound (EU)','veilbound',V),('Veilbound Deluxe Edition','veilbound',V),(W,'veilbound',W),(W+' (EU)','veilbound',W),('Dune Fall + Veilbound','veilbound','Dune Fall + Veilbound'),('Dune Fall + Veilbound','dune-fall','Dune Fall + Veilbound'),
    ('Iron Quay 4','iron-quay-iv','Iron Quay IV'),('Iron Quay 4 (EU)','iron-quay-iv','Iron Quay IV'),('Moss Harbor: Tides of Ash (EU)','moss-harbor-tides-of-ash','Moss Harbor: Tides of Ash'),("Briar's Saga (EU)",'briars-saga',"Briar's Saga"),
    ('Écluse Nord (EU)','ecluse-nord','Écluse Nord'),('Tom & Wren (EU)','tom-wren','Tom & Wren'),('Stone 7 (EU)','stone-7','Stone 7')): add('KEEP',g,'legit','0',t,OP,p)
for t,p in ((V,'veilbound-warden-edition'),('Kelm','kelm'),('Kelm (EU)','kelm')): add('INFO',None,'legit','0',t,OP,p)
SIZE={'BLOCK page':21,'BLOCK parent':13,'BLOCK parent spelling':6,'KEEP':43,'INFO':147}
assert C.Counter(g for g,_ in PLAN.values())==SIZE,C.Counter(g for g,_ in PLAN.values())
# Games of the catalogue. Only the three from Steam have a slug of their name, next to their IGDB twin.
STEAM={CV:'cinder-vale',CR:'cinder-vale-remastered','Harrow Deep':'harrow-deep'}
CAT=C.Counter([(n,'generated') for n in (D,V,W,CV,CR,'Harrow Deep','Tom & Wren','Écluse Nord','Iron Quay IV','Moss Harbor: Tides of Ash',"Briar's Saga",'Kelm','Kelm','Dune Fall + Veilbound','Stone 7','The Low Road','Rue Écluse','Écluse')]+list(STEAM.items()))
logs,saved=sys.argv[1:3]; bad=[]; R={}
def read(path):
    rows,cat={},C.Counter()
    if not os.path.exists(path): bad.append('missing file '+path); return rows
    for l in open(path,encoding='utf-8'):
        r=l.rstrip('\n').split('|')
        if r[1]=='cat': cat[r[2],re.sub(r'^game-[0-9a-f-]{36}$','generated',r[3])]+=1
        elif r[1]!='import':
            k=tuple(r[1:6])
            if len(r)!=7 or k not in PLAN: bad.append(f'{path}: unexpected row {l.strip()[:90]}')
            elif k in rows: bad.append(f'{path}: duplicate row {k}')
            else: rows[k]=r[6]
    bad.extend(f'{path}: missing row, {PLAN[k][0]} {k}' for k in PLAN if k not in rows)
    if cat!=CAT: bad.append(f'{path}: catalogue differs {dict((cat-CAT)+(CAT-cat))}')
    return rows
for t in TREES: R[t]=read(f'{logs}/page-{t}.txt')
for t in ('main','prev'):
    b=read(f'{saved}/page-{t}.txt'); bad.extend(f'{t}: differs from the pinned baseline {k}: {R[t][k]} saved {b[k]}' for k in PLAN if k in R[t] and k in b and R[t][k]!=b[k])
if bad:
    print(f'EVIDENCE problems: {len(bad)}'); [print('    ',x) for x in bad[:8]]; print('RESULT INVALID'); sys.exit(2)
print(f'evidence complete: {len(PLAN)} rows in each of 4 trees,',SIZE)
for t in TREES: print(t,{g:f'{sum(R[t][k]==w for k,(h,w) in PLAN.items() if h==g)} of {n}' for g,n in SIZE.items() if g!='INFO'})
code=0
for t in ('head','merge'):
    for k,(g,w) in PLAN.items():
        if g!='INFO' and R[t][k]!=w: code=1; print('MISS',t,g,'|',*k,'| want',w,'| got',R[t][k],'| main',R['main'][k])
for k in PLAN:
    if R['head'][k]!=R['merge'][k]: code=1; print('DIFF head and merge',k,R['head'][k],R['merge'][k])
print('INFO links of main that the head drops or changes, for a person to judge:')
for k in PLAN:
    if k[1]!='2' and R['main'][k]!='-' and R['main'][k]!=R['head'][k]: print('  ',*k,'|',R['main'][k],'->',R['head'][k])
print('RESULT',('PASS','FAIL')[code]); sys.exit(code)
