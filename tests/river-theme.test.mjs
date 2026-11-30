// The river theme (data/river.js): its organisms live in the water's spaces,
// meet their food there, and its pond stages clear with the forest's engine.
import test from 'node:test';
import {existsSync} from 'node:fs';
import assert from 'node:assert/strict';
import {useRiverTheme,riverSpecies,riverFoodRelations} from '../data/river.js';
import {stages,stageById,chapters,breeding,stageArt} from '../data/chapters.js';
import {organisms,organismById} from '../data/organisms.js';
import {placementConfig,speciesProfiles} from '../data/interaction-config.js';
import {foodRelations} from '../data/food-relations.js';
import {discoveryEvents} from '../data/event-config.js';
import {mealSentence} from '../data/student-text.js';
import {crisisQuestions} from '../data/crisis-reflection.js';
import {speciesCards} from '../data/species-cards.js';
import {webNodes,webRelations,wholeWeb} from '../js/systems/food-web-builder.js';
import {isPositionAllowed} from '../js/systems/placement-rules.js';
import {placeOrganism} from '../js/systems/placement.js';
import {createFeedingSystem} from '../js/systems/feeding.js';
import {feedingConfig} from '../data/ecology-config.js';
import {createWanderSystem} from '../js/systems/wander.js';
import {createEventSystem} from '../js/systems/events.js';
import {evaluateStability} from '../js/systems/stability.js';
import {createStageGameState,updateStage,stageBlockers,catchObservation,buyCheck,payFor,prepareOptions,prepareFor,taskDone,hitBoss,activeBoss,crisisChoice,chooseCrisisAction,collectTrash} from '../js/systems/chapter-stage.js';
useRiverTheme();
const layout={footprints:Object.fromEntries(Object.keys(organismById).map(id=>[id,{halfWidth:.01,above:.1,below:.02}])),blockedRects:[]};
const zoneOf=id=>placementConfig.zones[speciesProfiles[id].zone];

test('the river replaces the chapters and cards, and keeps the forest species known',()=>{
 assert.deepEqual(chapters.map(c=>c.chapterId).slice(0,2),['river-pond','river-upstream']);
 assert.deepEqual(stages.map(s=>s.stageId).slice(0,3),['1-1','1-2','1-3']);assert.equal(stageById['1-1'].title,'연못의 시작');
 assert.deepEqual(organisms.map(o=>o.id),riverSpecies.filter(s=>!s.invader).map(s=>s.id),'invaders are no card');
 assert.equal(organismById.grass.name,'강아지풀');
});

test('every pond organism starts inside its own living space',()=>{
 for(const stage of stages)for(const [id,x,y] of stage.organisms)assert.ok(isPositionAllowed(id,{x,y},layout),`${stage.stageId} ${id} ${x},${y}`);
});

test('every eater can reach where its food lives',()=>{
 for(const r of riverFoodRelations){
  const food=zoneOf(r.sourceSpeciesId),eater=zoneOf(r.targetSpeciesId);
  // Or within a leap of it (a frog's reach into the water).
  assert.ok(Math.max(food.top,eater.top)-Math.min(food.bottom,eater.bottom)<=(feedingConfig[r.targetSpeciesId]?.reach??0)&&Math.max(food.left,eater.left)<=Math.min(food.right,eater.right),r.relationId);
  assert.ok(foodRelations.includes(r)&&discoveryEvents[r.relationId],r.relationId);
 }
 assert.equal(mealSentence(riverFoodRelations[0]),'물벼룩이 작은 조류를 먹었어요.');
});

// A student who places what the stage asks for (the card's own space) and catches every 💡.
function place(s,id){
 if(!buyCheck(s,id).ok)return false;
 const z=zoneOf(id);
 for(const x of [.2,.3,.4,.5,.6])if(placeOrganism(s,id,{position:{x:z.left+(z.right-z.left)*x,y:(z.top+z.bottom)/2},isPlayArea:true,isUI:false},layout).ok){payFor(s,id);return true;}
 return false;
}
// Animals also wander as on the screen (a seeded random).
const seeded=(n=7)=>()=>(n=(n*16807)%2147483647)/2147483647;
function play(stageId,student,seconds=400){
 const s=createStageGameState(stageById[stageId]),f=createFeedingSystem(0),events=createEventSystem(0),wander=createWanderSystem(seeded());let next=0;
 for(let t=0;t<seconds*10&&!s.chapter.cleared;t++){
  if(s.simulationTime>=next){next=s.simulationTime+5;student(s);}
  wander.update(s.organisms,.1,layout);
  const r=f.update(s,.1,layout);if(!r.ticked)continue;
  if(r.removedIds?.length)wander.forget(r.removedIds);
  events.update(s,.5,r.feedingEvents);s.metrics.stability=evaluateStability(s).score;updateStage(s,.5,r.feedingEvents);
 }
 return s;
}
const careful=s=>{
 for(const o of [...s.chapter.offers])catchObservation(s,o.offerId);
 for(const b of stageBlockers(s))if(b.id==='missing')for(const m of b.species)place(s,m.id);
 for(const t of stageById[s.chapter.stageId].tasks)if(t.have&&!taskDone(s,t))place(s,t.have);
 if(prepareOptions(s).length)prepareFor(s,'wait');
 while(activeBoss(s.chapter))hitBoss(s);
 for(const t of stageById[s.chapter.stageId].tasks)if(t.decomposed&&!s.organisms.some(o=>o.speciesId==='water-decomposer'))place(s,'water-decomposer');
 const ch=crisisChoice(s);if(ch)chooseCrisisAction(s,ch.crisis.choices.findIndex(c=>c.right));
 for(const t of [...s.chapter.trash])collectTrash(s,t.trashId);
};

test('a careful student clears the pond stages; waiting alone does not',()=>{
 for(const id of ['1-1','1-2','1-3','1-4','2-1','2-2','2-3','2-4','3-1','3-2','3-3','3-4','4-1','4-2','4-3','4-4']){
  const s=play(id,careful);
  assert.ok(s.chapter.cleared,`${id} cleared`);
  assert.ok(stageById[id].tasks.every(t=>taskDone(s,t)),`${id} tasks`);
 }
 assert.equal(play('1-1',()=>{}).chapter.cleared,false,'no medaka, no chain');
});

test('a fed tadpole grows into a frog on the bank, which eats water striders',()=>{
 const s=createStageGameState(stageById['1-3']),f=createFeedingSystem(0);let grown=null,removed=[];
 for(let t=0;t<3000&&!grown;t++){const r=f.update(s,.1,layout);if(!r.ticked)continue;const out=updateStage(s,.5,r.feedingEvents);if(out.removed?.length){removed.push(...out.removed);f.forget(out.removed);}grown=out.grown.find(o=>o.speciesId==='frog')||grown;}
 assert.ok(grown,'a frog');assert.ok(removed.length>=1,'its tadpole is gone');
 assert.ok(isPositionAllowed('frog',grown.position,layout),'on the bank');
 assert.ok(taskDone(s,{grow:'frog'}));
 assert.ok(foodRelations.some(r=>r.sourceSpeciesId==='water-strider'&&r.targetSpeciesId==='frog'));
});

// Playtest: the frog ate a water strider or two, then starved. Most of the
// surface was out of its reach, and the striders, once eaten, were gone.
test('the frog reaches water striders anywhere on the surface, and they lay eggs, so the frog keeps eating',()=>{
 const strider=zoneOf('water-strider'),frog=zoneOf('frog');
 assert.ok(frog.left<=strider.left&&frog.right>=strider.right&&frog.top<=strider.top+.08,'the whole surface is within the frog\'s reach');
 for(const seed of [3,7,11]){
  const s=createStageGameState(stageById['1-3']),f=createFeedingSystem(0),wander=createWanderSystem(seeded(seed));let meals=0,born=0,grownAt=null;
  for(let t=0;t<6000;t++){wander.update(s.organisms,.1,layout);const r=f.update(s,.1,layout);if(!r.ticked)continue;
   const out=updateStage(s,.5,r.feedingEvents);if(out.removed?.length)f.forget(out.removed);
   grownAt??=out.grown?.some(o=>o.speciesId==='frog')?t:null;
   meals+=r.feedingEvents.filter(e=>e.consumerSpeciesId==='frog').length;born+=out.born?.filter(o=>o.speciesId==='water-strider').length||0;}
  assert.ok(grownAt!==null,`seed ${seed}: a frog`);
  assert.ok(born>=1,`seed ${seed}: young water striders: ${born}`);
  assert.ok(meals>=4,`seed ${seed}: the frog keeps eating: ${meals} meals in ${((6000-grownAt)/10).toFixed(0)}s`);
  assert.ok(s.organisms.some(o=>o.speciesId==='frog'),`seed ${seed}: and is alive at the end`);
 }
});

// A frog also eats small fish: a medaka that comes up near the surface is
// within a frog's leap from the water's edge; the frog stays in its own space.
test('a frog leaps at a medaka that comes up near the surface',()=>{
 assert.ok(foodRelations.some(r=>r.sourceSpeciesId==='medaka'&&r.targetSpeciesId==='frog'));
 let fish=0;
 for(const stageId of ['1-3','1-4'])for(const seed of [3,7,11,13,17]){
  const s=createStageGameState(stageById[stageId]),f=createFeedingSystem(0),wander=createWanderSystem(seeded(seed));
  for(let t=0;t<6000;t++){wander.update(s.organisms,.1,layout);const r=f.update(s,.1,layout);if(!r.ticked)continue;
   const out=updateStage(s,.5,r.feedingEvents);if(out.removed?.length)f.forget(out.removed);
   for(const e of r.feedingEvents.filter(e=>e.consumerSpeciesId==='frog'&&e.foodSpeciesId==='medaka')){fish++;
    const frog=s.organisms.find(o=>o.instanceId===e.consumerInstanceId);assert.ok(isPositionAllowed('frog',frog.position,layout),'the frog stays in its own space');}}
 }
 assert.ok(fish>=1,`the frog caught a medaka: ${fish}`);
});

test('a crucian carp now and then rises near the surface, where a heron at the water\'s edge catches it',()=>{
 const heron=placementConfig.zones[speciesProfiles['grey-heron'].zone];
 assert.ok(heron.bottom<.7,'the heron stays at the water\'s edge, not down on the bed');
 const s=createStageGameState(stageById['4-1']),wander=createWanderSystem(seeded());
 const carp=s.organisms.find(o=>o.speciesId==='crucian-carp');carp.position={x:.4,y:.85};let top=1;
 for(let t=0;t<1200;t++){wander.update(s.organisms,.1,layout);top=Math.min(top,carp.position.y);}
 assert.ok(top<=heron.bottom,`it came up within the heron's reach: ${top}`);
});

test('the question after a river crisis is about the river, not the forest',()=>{
 const forest=Object.values(organismById).filter(o=>!riverSpecies.some(s=>s.id===o.id)).map(o=>o.name);
 for(const kind of new Set(chapters.flatMap(c=>c.events))){
  assert.ok(crisisQuestions[kind]?.length,kind);
  for(const q of crisisQuestions[kind]){
   const text=[q.question,...q.choices,q.explanation].join(' ');
   assert.ok(!forest.some(name=>text.includes(name)),`${kind}: ${text}`);
   assert.ok(!text.includes('숲'),`${kind}: ${text}`);
  }
 }
});

test('every invader has its own question for after it is tapped out',()=>{
 for(const stage of stages)for(const id of stage.boss?.species||[]){
  const set=crisisQuestions['invader:'+id];assert.ok(set?.length,id);
  for(const q of set){assert.ok(q.answer>=0&&q.answer<q.choices.length);assert.ok(!(q.question+q.explanation).includes('숲'),id);}
 }
});

test('an invader comes after a star, eats natives until tapped out, and stalls the stars',()=>{
 const s=createStageGameState(stageById['1-4']);let c=s.chapter;assert.ok(place(s,'catfish'));
 // Let a star grow without tapping: the invader comes and eats.
 const f=createFeedingSystem(0);let ate=0,seen=null;
 for(let t=0;t<4000&&ate<2;t++){const r=f.update(s,.1,layout);if(!r.ticked)continue;const out=updateStage(s,.5,r.feedingEvents);if(out.removed?.length)f.forget(out.removed);ate+=out.bossAte?.length||0;seen=activeBoss(c)||seen;}
 assert.ok(seen&&seen.speciesId==='bullfrog','the bullfrog came after the first star');
 assert.ok(ate>=2&&seen.eaten>=2,'it ate natives while it stayed');
 assert.ok(stageBlockers(s).some(b=>b.id==='invader'),'stars stall');
 let r;for(let i=0;i<15;i++)r=hitBoss(s);
 assert.ok(r.done&&!activeBoss(c)&&!s.organisms.some(o=>o.speciesId==='bullfrog'),'15 taps send it away');
 assert.ok(!stageBlockers(s).some(b=>b.id==='invader'));
});

for(const [stageId,kind] of [['2-4','valley-trash'],['3-3','sewage'],['4-2','factory-waste'],['4-3','oil-spill']])test(`${kind}: a people-made river crisis asks how to stop it before it can be cleaned up`,()=>{
 const s=createStageGameState(stageById[stageId]),f=createFeedingSystem(0),events=createEventSystem(0);
 let open=null,next=0;
 for(let t=0;t<9000&&!open;t++){
  if(s.simulationTime>=next){next=s.simulationTime+5;for(const o of [...s.chapter.offers])catchObservation(s,o.offerId);for(const b of stageBlockers(s))if(b.id==='missing')for(const m of b.species)place(s,m.id);}
  const r=f.update(s,.1,layout);if(!r.ticked)continue;events.update(s,.5,r.feedingEvents);s.metrics.stability=evaluateStability(s).score;updateStage(s,.5,r.feedingEvents);open=crisisChoice(s);}
 assert.ok(open&&open.record.kind===kind,'the crisis asks first');
 for(let t=0;t<200&&!s.chapter.trash.length;t++){const r=f.update(s,.1,layout);if(r.ticked)updateStage(s,.5,r.feedingEvents);}
 assert.equal(collectTrash(s,s.chapter.trash[0].trashId).reason,'choose','no cleaning before choosing');
 const wrong=open.crisis.choices.findIndex(c=>!c.right),right=open.crisis.choices.findIndex(c=>c.right);
 const w=chooseCrisisAction(s,wrong);assert.ok(!w.ok&&w.why,'a wrong choice says why');
 assert.ok(chooseCrisisAction(s,right).ok);assert.equal(crisisChoice(s),null);
 assert.ok(collectTrash(s,s.chapter.trash[0].trashId).ok,'now it can be cleaned up');
});

test('each part of the river has its own food web of the creatures met there; together they make one',()=>{
 const met=c=>new Set([...c.newSpecies,...c.stages.flatMap(st=>[...st.inventory,...st.organisms.map(o=>o[0])])].filter(id=>!organismById[id].invader));
 for(const c of chapters){
  const nodes=webNodes(c.number);
  assert.deepEqual(new Set(nodes),met(c),c.chapterId);
  assert.ok(nodes.length<=14,`${c.chapterId}: ${nodes.length} fit on the board`);
  assert.ok(webRelations(nodes).length>=9,`${c.chapterId} is a web`);
 }
 // The whole river: every creature once, in the part where it was first met.
 const home=wholeWeb();
 assert.deepEqual(new Set(Object.keys(home)),new Set(chapters.flatMap(c=>[...met(c)])));
 assert.equal(home['stone-diatom'],2);assert.equal(home.otter,3);assert.equal(home['crucian-carp'],3);assert.equal(home.reed,4);
 assert.ok(webRelations(Object.keys(home)).some(r=>home[r.sourceSpeciesId]!==home[r.targetSpeciesId]),'arrows cross from one part to another');
});

test('in every part of the river a food animal breeds, and a fed pair has young',()=>{
 for(const c of chapters){
  const met=new Set(c.stages.flatMap(st=>[...st.inventory,...st.organisms.map(o=>o[0])]));
  const breeders=[...met].filter(id=>breeding.species[id]&&foodRelations.some(r=>r.sourceSpeciesId===id));
  assert.ok(breeders.length>=1,`${c.chapterId}: ${breeders}`);
 }
 const s=createStageGameState(stageById['1-1']),f=createFeedingSystem(0);
 assert.ok(place(s,'medaka')&&place(s,'medaka'),'a pair of medaka');
 let young=null;
 for(let t=0;t<3000&&!young;t++){const r=f.update(s,.1,layout);if(!r.ticked)continue;young=updateStage(s,.5,r.feedingEvents).born?.find(o=>o.speciesId==='medaka')||young;}
 assert.ok(young&&isPositionAllowed('medaka',young.position,layout),'a young medaka in the water');
});

test('an otter lives in 3-2 too, and in 4-4 with its burrow in the downstream bank',()=>{
 for(const id of ['3-2','4-4']){
  const stage=stageById[id],otter=stage.organisms.find(o=>o[0]==='otter');
  assert.ok(otter,`${id} starts with an otter`);
  const fish=new Set(stage.organisms.map(o=>o[0]));
  assert.ok(foodRelations.filter(r=>r.targetSpeciesId==='otter'&&fish.has(r.sourceSpeciesId)).length>=2,`${id}: the otter has fish to eat`);
 }
 assert.match(stageArt(stageById['4-4']).src,/burrow/);assert.ok(stageArt(stageById['4-4']).shore.burrow,'4-4 draws the burrow');
 assert.ok(!stageArt(stageById['4-1']).shore.burrow,'the other downstream stages keep their plain bank');
 assert.equal(stageArt(stageById['3-2']),stageById['3-2'].chapter.art,'a stage without its own picture uses its chapter\'s');
});

test('every river creature\'s card shows real photos, each with who took it, its licence and where it is from',()=>{
 for(const s of riverSpecies){
  const photos=speciesCards[s.id].photos;
  assert.ok(photos.length>=1&&photos.length<=3,`${s.id}: ${photos.length} photos`);
  for(const p of photos){
   assert.ok(existsSync(new URL('..'+p.src.slice(1),import.meta.url)),p.src);
   assert.match(p.credit,/ · (CC BY(-SA)? [0-9.]+|CC0|Public domain|PD)/,`${s.id}: ${p.credit}`);
   assert.match(p.source,/^https:\/\/commons\.wikimedia\.org\/wiki\/File:/);
   assert.ok(p.w>0&&p.h>0);
  }
 }
});
