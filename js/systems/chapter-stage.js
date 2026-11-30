import {createGameState} from '../state/game-state.js';
import {themeWords as W} from '../../data/themes.js';
import {createOrganismInstance} from '../state/organism-instance.js';
import {createPointEconomyState,recordPointChange} from '../state/point-economy-state.js';
import {survivalStage} from './population.js';
import {startEnvironmentEvent,currentEnvironmentEvent} from './environment-events.js';
import {executeManagement,validateManagement} from './management.js';
import {removeOrganism,addOrganism} from './lifecycle.js';
import {foodResourceConfig} from '../../data/ecology-config.js';
import {managementActions} from '../../data/management-actions.js';
import {foodRelations} from '../../data/food-relations.js';
import {organismById} from '../../data/organisms.js';
import {stageConfig as config,stageById,crises,crisisForFactor,breeding,growth,invaderPrey} from '../../data/chapters.js';
import {placementConfig,speciesProfiles} from '../../data/interaction-config.js';

// A fresh stage forest. Chapter mode never writes the regular forest save.
export function createStageGameState(stage) {
  const s = createGameState();
  s.organisms = stage.organisms.map(([id, x, y = .72], i) => createOrganismInstance(id, `${stage.stageId}-${id}-${i + 1}`, {x, y}));
  s.nextInstanceSequence = s.organisms.length + 1;
  s.inventory.forEach(card => card.acquired = stage.inventory.includes(card.speciesId));
  const ids = [...new Set(s.organisms.map(o => o.speciesId))];
  s.population.introductions = Object.fromEntries(ids.map(id => [id, {count: s.organisms.filter(o => o.speciesId === id).length, nextAt: 0}]));
  for (const [factor, value] of Object.entries(stage.environment || {})) s.environment[factor].value = value;
  s.metrics.points = stage.points;
  s.pointEconomy = createPointEconomyState(stage.points);
  // The stage starts its own event when the first seed grows.
  s.environmentEvents.nextAt = Number.MAX_SAFE_INTEGER;
  s.chapter = {stageId: stage.stageId, seeds: 0, seedProgress: 0, lastMealAt: null,
    observations: 0, offers: [], offerSequence: 0, lastOfferAt: null, lastWork: 0, lastDecomposedAt: null,
    decompositionBoost: config.decompositionBoost, predatorSatiety: config.predatorSatiety, warning: null, trash: [], trashSequence: 0, lastTrashAt: null, trashCollected: 0, crisisLog: [], breeding: {}, births: [],
    eventsStarted: 0, cleared: false, clearedAt: null};
  return s;
}

const consumers = s => s.organisms.filter(o => 'hunger' in o);
const foodPlants = s => s.organisms.filter(o => 'foodStock' in o && foodResourceConfig[o.speciesId]);
export function foodRatio(s) {
  const plants = foodPlants(s);
  return plants.length ? plants.reduce((sum, o) => sum + o.foodStock / foodResourceConfig[o.speciesId].maximum, 0) / plants.length : 0;
}

// What each organism shows in the forest: the same rules that stall seeds.
export function needStates(s) {
  const states = new Map();
  for (const o of consumers(s)) {
    const searching = o.hunger >= .6 ? o.foodShortageDuration || 0 : 0;
    if (['severe', 'weak'].includes(survivalStage(o)) || searching >= config.hungrySeconds) states.set(o.instanceId, 'starving');
    else if (searching >= config.hungryNoticeSeconds) states.set(o.instanceId, 'hungry');
  }
  for (const o of foodPlants(s)) if (o.foodStock / foodResourceConfig[o.speciesId].maximum < config.minimumFoodRatio) states.set(o.instanceId, 'eaten');
  return states;
}

// Cards that would fix what is stalling the seeds right now.
export function neededCards(s, blockers = stageBlockers(s)) {
  const owned = id => s.inventory.some(c => c.speciesId === id && c.acquired), cards = new Set();
  const foodsOf = ids => foodRelations.filter(r => ids.has(r.targetSpeciesId) && owned(r.sourceSpeciesId)).map(r => r.sourceSpeciesId);
  for (const b of blockers) {
    if (b.id === 'missing') b.species.forEach(m => owned(m.id) && cards.add(m.id));
    if (b.id === 'depleted') foodsOf(new Set(consumers(s).map(o => o.speciesId))).filter(id => foodResourceConfig[id]).forEach(id => cards.add(id));
    if (b.id === 'starving') { const needs = needStates(s); foodsOf(new Set(consumers(s).filter(o => needs.get(o.instanceId) === 'starving').map(o => o.speciesId))).forEach(id => cards.add(id)); }
    if (b.id === 'noDecomposition') ['mushroom', 'litter-mold', 'earthworm'].filter(owned).forEach(id => cards.add(id));
    if (b.id === 'needBirth' && owned(b.speciesId) && s.organisms.filter(o => o.speciesId === b.speciesId).length < 2) cards.add(b.speciesId);
    if (b.id === 'needGrow') { const young = Object.keys(growth).find(id => growth[id].into === b.speciesId); if (young && owned(young) && !s.organisms.some(o => o.speciesId === young)) cards.add(young); }
    if (b.id === 'needObserve') { const r = foodRelations.find(x => x.relationId === b.relationId); for (const id of [r.sourceSpeciesId, r.targetSpeciesId]) if (owned(id) && !s.organisms.some(o => o.speciesId === id)) cards.add(id); }
  }
  return cards;
}

// Work done by decomposers and earthworms, not the always-on background decay.
const decomposerWork = s => Object.values(s.learningGoalProgress?.work || {}).reduce((sum, v) => sum + v, 0) + (s.decomposition.earthwormProcessed || 0);

// Why seeds are not growing right now, most actionable first. Empty = balanced.
export function stageBlockers(s) {
  const c = s.chapter, stage = stageById[c.stageId], list = [];
  // An invader in the water stalls the stars until it is tapped out: said first.
  const invader = activeBoss(c);
  if (invader) list.push({id: 'invader', speciesId: invader.speciesId});
  if (!consumers(s).length) list.push({id: 'noConsumer'});
  const missing = Object.entries(stage.requiredSpecies || {}).filter(([id, n]) => s.organisms.filter(o => o.speciesId === id).length < n).map(([id, n]) => ({id, need: n}));
  if (missing.length && consumers(s).length) list.push({id: 'missing', species: missing});
  // Weather (sunlight, water) works through the ecology: plants grow slower and
  // food runs short. A prepared forest can ride it out, so it does not stall
  // seeds by itself. Soil and air damaged by people do, until it is cleaned up.
  const bad = Object.keys(s.environment).filter(k => s.environment[k].value < config.minimumEnvironment && crisisForFactor(k, stage)?.human !== false);
  if (bad.length) list.push({id: 'environment', factors: bad});
  // Hungry and unable to find food for a while: visible long before starvation.
  const needs = needStates(s);
  if ([...needs.values()].includes('starving')) list.push({id: 'starving'});
  if (foodRatio(s) < config.minimumFoodRatio) list.push({id: 'depleted'});
  if (stage.needsDecomposition && (c.lastDecomposedAt === null || s.simulationTime - c.lastDecomposedAt > config.recentMealSeconds)) list.push({id: 'noDecomposition'});
  if (consumers(s).length && (c.lastMealAt === null || s.simulationTime - c.lastMealAt > config.recentMealSeconds)) list.push({id: 'noMeal'});
  // The third star needs a young one born here from two parents.
  if (stage.birthRequired && c.seeds >= config.seedsToClear - 1 && !c.births.some(b => b.speciesId === stage.birthRequired)) list.push({id: 'needBirth', speciesId: stage.birthRequired});
  // A stage that asks to watch one meal: the third star waits for its 💡.
  if (stage.observeRequired && c.seeds >= config.seedsToClear - 1 && !(c.caught || []).includes(stage.observeRequired)) list.push({id: 'needObserve', relationId: stage.observeRequired});
  // A stage about growing up (올챙이가 개구리로): the third star waits for it.
  if (stage.growRequired && c.seeds >= config.seedsToClear - 1 && !(c.grown || []).some(g => g.speciesId === stage.growRequired)) list.push({id: 'needGrow', speciesId: stage.growRequired});
  return list;
}

// Event i waits for seed i+1 and for the previous event to end, then is
// announced warningSeconds before it starts.
function startDueEvent(s) {
  const c = s.chapter, events = stageById[c.stageId].events;
  if (c.warning) {
    if (s.simulationTime < c.warning.startsAt) return null;
    const kind = c.warning.kind;
    c.warning = null; c.eventsStarted++;
    const record = openCrisis(c);
    if (record) record.startedAt = s.simulationTime;
    const event = startEnvironmentEvent(s, kind);
    if (event) { event.duration = config.crisisSeconds; event.recoverySeconds = config.crisisRecoverySeconds; }
    return event;
  }
  if (c.eventsStarted >= events.length || c.seeds <= c.eventsStarted || currentEnvironmentEvent(s)) return null;
  c.warning = {kind: events[c.eventsStarted], startsAt: s.simulationTime + config.warningSeconds};
  // Every crisis is recorded and judged. A natural one cannot be stopped, only
  // prepared for (the choice is kept); a people-made one is tackled as it comes.
  // A people-made crisis with choices (the river's) is tackled by first
  // choosing how to stop it (solved), then cleaning up.
  c.crisisLog.push({kind: c.warning.kind, human: Boolean(crises[c.warning.kind].human), choice: null, stalled: 0, startedAt: null, endedAt: null, outcome: null, solved: !crises[c.warning.kind].choices, tries: 0});
  return null;
}

// Litter or smog appears while a human-made crisis is active and harms its
// factor for as long as it lies in the forest.
function updateTrash(s, seconds) {
  const c = s.chapter, time = s.simulationTime, event = currentEnvironmentEvent(s), crisis = event && crises[event.kind];
  if (crisis?.human && event.phase === 'active' && c.trash.length < config.trashMax && (c.lastTrashAt === null || time - c.lastTrashAt >= config.trashInterval)) {
    c.lastTrashAt = time;
    const n = ++c.trashSequence;
    // Litter comes as one of its pieces in turn; at is when it fell.
    const pieces = crisis.pieces, piece = pieces ? pieces[(n - 1) % pieces.length] : null;
    // Where it falls: the forest floor, or the crisis's own place (an oil slick
    // on the water, a drain pipe on the bank); a piece may have its own.
    const area = {left: .12, right: .86, y: .74, ...crisis.area, ...(piece && crisis.pieceAreas?.[piece])};
    c.trash.push({trashId: `trash-${n}`, kind: event.kind, x: area.left + (area.right - area.left) * ((n * .618) % 1), y: area.y, ...(piece && {piece}), at: time});
  }
  for (const item of c.trash) {
    const factor = s.environment[crises[item.kind].factor];
    factor.value = Math.max(Math.min(factor.value, config.trashFloor), factor.value - config.trashDamage * seconds);
  }
}
export function collectTrash(s, trashId) {
  const c = s.chapter, item = c?.trash.find(t => t.trashId === trashId);
  if (!item) return {ok: false};
  if (crisisChoice(s)) return {ok: false, reason: 'choose'};
  c.trash = c.trash.filter(t => t !== item);
  c.trashCollected++;
  s.metrics.points += config.trashReward;
  recordPointChange(s, 'study', config.trashReward, `chapter-trash:${trashId}`, trashId);
  return {ok: true, item, message: crises[item.kind].collected || `${crises[item.kind].item}를 치웠어요. 치우지 않으면 ${W.place}이 계속 망가져요.`};
}
function growSeeds(s) {
  const c = s.chapter, seedSeconds = stageById[c.stageId].seedSeconds, result = {seedGained: false, eventStarted: null, cleared: false};
  while (!c.cleared && c.seedProgress >= seedSeconds) {
    c.seedProgress -= seedSeconds;
    c.seeds++;
    result.seedGained = true;
    result.eventStarted = startDueEvent(s) || result.eventStarted;
    if (c.seeds >= config.seedsToClear) {
      c.cleared = true;
      c.clearedAt = s.simulationTime;
      // A crisis still under way ends with the stage; its outcome joins the clear.
      for (const record of c.crisisLog) if (record.endedAt === null) settleCrisis(s, record);
      // A crisis only announced when the stage clears never comes.
      c.warning = null;
      c.seedProgress = 0;
      result.cleared = true;
    }
  }
  return result;
}

// Called once per ecology tick, after feeding. Offers expire on the game clock,
// so they also wait while a reading dialog pauses the forest.
export function updateStage(s, seconds, feedingEvents = []) {
  const c = s.chapter;
  if (!c || c.cleared) return {seedGained: false, eventStarted: null, cleared: false};
  const time = s.simulationTime;
  if (feedingEvents.length) c.lastMealAt = time;
  const work = decomposerWork(s);
  if (work > c.lastWork + 1e-9) c.lastDecomposedAt = time;
  c.lastWork = work;
  c.offers = c.offers.filter(o => o.expiresAt > time);
  // A hunt is rarer than grazing: it always shows a 💡, grazing at most every 6 s.
  const hunt = feedingEvents.find(e => foodRelations.find(r => r.relationId === e.relationId)?.feedingMode === 'predation');
  const meal = hunt || feedingEvents.at(-1);
  if (meal && (hunt || c.lastOfferAt === null || time - c.lastOfferAt >= config.observationInterval)) {
    c.lastOfferAt = time;
    c.offers.push({offerId: `offer-${++c.offerSequence}`, relationId: meal.relationId, consumerInstanceId: meal.consumerInstanceId, expiresAt: time + config.observationLifetime});
  }
  updateTrash(s, seconds);
  const born = updateBreeding(s, seconds);
  const grew = updateGrowth(s, seconds);
  const boss = updateBoss(s);
  // In a shop the price limits how fast animals come back, so the regular
  // forest's wait before reintroducing an eaten species is lifted here.
  for (const intro of Object.values(s.population.introductions)) if (intro.nextAt > time) intro.nextAt = time;
  const stalled = stageBlockers(s).length > 0;
  if (!stalled) c.seedProgress += seconds;
  const crisis = openCrisis(c);
  if (crisis?.startedAt !== null && crisis) {
    if (stalled) crisis.stalled += seconds;
    if (!currentEnvironmentEvent(s)) settleCrisis(s, crisis);
  }
  // Read by the feeding system: food plants regrow slowly while cloud or drought lasts.
  const event = currentEnvironmentEvent(s);
  c.foodRecovery = event?.phase === 'active' && !crises[event.kind]?.human ? config.crisisFoodRecovery : 1;
  const result = growSeeds(s);
  if (!c.cleared) result.eventStarted = startDueEvent(s) || result.eventStarted;
  // born: young from two parents (told as births); grown and arrived (an
  // invader) are new organisms too, told their own way.
  result.born = born;
  result.grown = grew.added;
  result.arrived = boss.added;
  result.removed = [...grew.removed, ...boss.removed];
  result.bossAte = boss.ate;
  return result;
}

// A caught observation always counts; it helps seeds only in a balanced forest,
// so crowding a forest with hungry animals cannot farm seeds.
export function catchObservation(s, offerId) {
  const c = s.chapter, offer = c?.offers.find(o => o.offerId === offerId);
  if (!offer || c.cleared) return {ok: false, bonus: false, seedGained: false, eventStarted: null, cleared: false};
  c.offers = c.offers.filter(o => o !== offer);
  c.observations++;
  (c.caught ??= []).includes(offer.relationId) || c.caught.push(offer.relationId);
  s.metrics.points += config.observationReward;
  recordPointChange(s, 'study', config.observationReward, `chapter-observation:${offer.offerId}`, offer.offerId);
  const bonus = !stageBlockers(s).length;
  if (bonus) c.seedProgress += config.observationBonusSeconds;
  return {ok: true, bonus, offer, ...growSeeds(s)};
}

// One-tap care for each bad environment factor, using the game's own actions
// and costs. Water and soil care need the forest's active environment alert.
const careAction = {water: 'water-care', soil: 'soil-care', sunlight: 'habitat-care', air: 'habitat-care'};
function careTarget(s, factor) {
  if (careAction[factor] === 'habitat-care') return {sourceType: 'environment', sourceId: factor};
  return s.events.find(e => e.status === 'active' && e.sourceType === 'environment' && e.payload?.factor === factor)?.eventId ?? null;
}
export function careOptions(s) {
  const stage = stageById[s.chapter.stageId];
  return Object.keys(s.environment).filter(f => s.environment[f].value < config.minimumEnvironment && crisisForFactor(f, stage)?.care).map(factor => {
    const actionId = careAction[factor], target = careTarget(s, factor);
    const check = target ? validateManagement(s, actionId, target) : {ok: false, message: '환경의 변화가 생물에게 나타날 때까지 조금 기다려요.'};
    const cost = managementActions.find(action => action.actionId === actionId).cost;
    return {factor, actionId, cost, label: crisisForFactor(factor, stage).care, ok: check.ok, message: check.ok ? '' : check.message};
  });
}
export function careFor(s, factor) {
  const target = careTarget(s, factor);
  return target ? executeManagement(s, careAction[factor], target) : {ok: false, message: '환경의 변화가 생물에게 나타날 때까지 조금 기다려요.'};
}

// The shop. Placement itself stays the game's own rule; the stage only charges.
export const priceOf = id => config.prices[id] ?? 5;
export function buyCheck(s, id) {
  const price = priceOf(id);
  return s.metrics.points >= price ? {ok: true, price} : {ok: false, price, message: `포인트가 ${price - s.metrics.points}점 부족해요. ${W.place}에서 💡를 잡아 포인트를 모아요.`};
}
export function payFor(s, id) {
  const price = priceOf(id);
  s.metrics.points -= price;
  recordPointChange(s, 'management', -price, `chapter-buy:${id}:${s.nextInstanceSequence}`, id);
  return price;
}

// A short stage goal (data/chapters.js tasks), ticked from the stage state.
export function taskDone(s, task) {
  const c = s.chapter, count = id => s.organisms.filter(o => o.speciesId === id).length;
  if (task.have) return count(task.have) >= (stageById[c.stageId].requiredSpecies?.[task.have] || 1);
  if (task.birth) return c.births.some(b => b.speciesId === task.birth);
  if (task.balance) return c.seeds > 0;
  if (task.crisis) return c.crisisLog.some(r => r.kind === task.crisis && r.endedAt !== null);
  if (task.decomposer) return s.organisms.some(o => organismById[o.speciesId]?.role === 'decomposer');
  if (task.decomposed) return c.lastDecomposedAt !== null;
  if (task.observe) return (c.caught || []).includes(task.observe);
  if (task.grow) return (c.grown || []).some(g => g.speciesId === task.grow);
  if (task.invader) return (c.bosses || []).filter(b => b.defeatedAt !== null).length >= (stageById[c.stageId].boss?.species.length || 1);
  return false;
}

// Nothing can change any more: no card is affordable, and nothing can earn a
// point (no 💡 or litter to tap, no animal with something to eat). Only
// starting the stage again helps.
export function isStuck(s) {
  const c = s.chapter;
  if (!c || c.cleared || c.offers.length || c.trash.length) return false;
  const cards = s.inventory.filter(card => card.acquired);
  if (cards.some(card => buyCheck(s, card.speciesId).ok)) return false;
  const here = new Set(s.organisms.map(o => o.speciesId));
  return !consumers(s).some(o => foodRelations.some(r => r.targetSpeciesId === o.speciesId && here.has(r.sourceSpeciesId)));
}

// Preparing for weather: it cannot be changed, but the forest can be made
// sturdier before it comes. The outcome shows in the real ecology.
const openCrisis = c => c.crisisLog.find(r => r.endedAt === null) || null;
const plantEaters = s => s.organisms.filter(o => 'hunger' in o && foodRelations.some(r => r.targetSpeciesId === o.speciesId && r.feedingMode === 'resource'));
function reducible(s) {
  const required = stageById[s.chapter.stageId].requiredSpecies || {}, groups = {};
  for (const o of plantEaters(s)) (groups[o.speciesId] ??= []).push(o);
  return Object.entries(groups).filter(([id, list]) => list.length > Math.max(1, required[id] || 0)).sort((a, b) => b[1].length - a[1].length)[0] || null;
}
export function prepareOptions(s) {
  const c = s.chapter, record = openCrisis(c);
  if (!record || record.choice || record.human) return [];
  const plant = stageById[c.stageId].inventory.find(id => foodResourceConfig[id]), extra = reducible(s);
  return [
    {id: 'plant', speciesId: plant, ok: Boolean(plant)},
    {id: 'reduce', speciesId: extra?.[0] ?? null, ok: Boolean(extra)},
    {id: 'wait', ok: true},
  ];
}
export function prepareFor(s, choice) {
  const c = s.chapter, record = openCrisis(c);
  if (!record || record.choice) return {ok: false};
  const option = prepareOptions(s).find(o => o.id === choice);
  if (!option?.ok) return {ok: false};
  // Planting is bought like any card: short of points, nothing is chosen yet.
  if (choice === 'plant' && !buyCheck(s, option.speciesId).ok) return {ok: false, reason: 'points', message: buyCheck(s, option.speciesId).message};
  record.choice = choice;
  if (choice === 'reduce') {
    const [, list] = reducible(s), target = list.at(-1);
    removeOrganism(s, target.instanceId, 'release');
    return {ok: true, choice, removedId: target.instanceId, speciesId: target.speciesId};
  }
  return {ok: true, choice, speciesId: option.speciesId};
}
// A crisis ends with a verdict from the stars' stall time: a sturdy forest
// earns points, a worn-out one loses half of the next star's progress.
function settleCrisis(s, record) {
  const c = s.chapter;
  record.endedAt = s.simulationTime;
  if (record.stalled <= config.crisisStrongMaxStall) {
    record.outcome = 'strong';
    s.metrics.points += config.crisisStrongReward;
    recordPointChange(s, 'study', config.crisisStrongReward, `chapter-crisis:${record.kind}:${Math.round(record.startedAt ?? 0)}`, record.kind);
  } else if (record.stalled >= config.crisisTiredMinStall) {
    record.outcome = 'tired';
    record.lostProgress = c.cleared ? 0 : c.seedProgress / 2;
    c.seedProgress -= record.lostProgress;
  } else record.outcome = 'held';
}
// The finished crisis not yet shown to the student, if any.
export const crisisReport = s => s.chapter.crisisLog.find(r => r.endedAt !== null && !r.reported) || null;
export const markReported = record => { record.reported = true; };

// Breeding: two grown animals of one species, both fed and well, become a pair;
// after healthySeconds a young one is on its way (egg or nest) and is born
// waitSeconds later. Only parents in the forest make young.
export const isYoung = (s, o) => o.chapterBornAt !== undefined && s.simulationTime - o.chapterBornAt < breeding.youngSeconds;
function wellParent(s, o) {
  return !isYoung(s, o) && (o.hunger ?? 0) <= .8 && !['severe', 'weak'].includes(survivalStage(o));
}
export function breedingState(s) {
  const out = {};
  for (const [id, rule] of Object.entries(breeding.species)) {
    if (!breedsHere(s, id)) continue;
    const all = s.organisms.filter(o => o.speciesId === id), well = all.filter(o => wellParent(s, o)), memory = s.chapter.breeding[id];
    if (!all.length && !memory?.pending) continue;
    out[id] = {count: all.length, pair: well.length >= 2 && all.length < breeding.maximum ? well.slice(0, 2).map(o => o.instanceId) : [], healthy: memory?.healthy || 0, pending: memory?.pending || null, rule};
  }
  return out;
}
const breedsHere = (s, id) => !breeding.species[id].onlyWhenAsked || stageById[s.chapter.stageId].birthRequired === id;
// The pond stage of a frog egg growing now (egg, tadpole, froglet), or null.
export function pondStage(s) {
  for (const [id, rule] of Object.entries(breeding.species)) {
    const pending = rule.pond && s.chapter.breeding[id]?.pending;
    if (pending) return rule.pond.find(p => 1 - pending.remaining / pending.total < p.until) || rule.pond.at(-1);
  }
  return null;
}
function updateBreeding(s, seconds) {
  const c = s.chapter, time = s.simulationTime, born = [];
  for (const [id, rule] of Object.entries(breeding.species)) {
    if (!breedsHere(s, id)) continue;
    const memory = c.breeding[id] ??= {healthy: 0, pending: null};
    const all = s.organisms.filter(o => o.speciesId === id), well = all.filter(o => wellParent(s, o));
    if (memory.pending) {
      memory.pending.remaining -= seconds;
      if (memory.pending.remaining > 0) continue;
      const child = all.length < breeding.maximum ? addOrganism(s, id, {...memory.pending.position}, 'reproduction', {mode: 'chapter-pair'}) : null;
      if (child) { child.chapterBornAt = time; c.births.push({speciesId: id, instanceId: child.instanceId, at: time}); born.push(child); }
      memory.pending = null; memory.healthy = 0;
      continue;
    }
    memory.healthy = well.length >= 2 && all.length < breeding.maximum ? memory.healthy + seconds : 0;
    if (memory.healthy >= rule.healthySeconds) {
      const parent = well[0];
      memory.pending = {remaining: rule.waitSeconds, total: rule.waitSeconds, parentId: parent.instanceId,
        // A frog's egg is laid in the pond; the young frog comes out at its edge.
        position: rule.pond ? {x: .21, y: .72} : {x: Math.min(.92, Math.max(.08, parent.position.x + (parent.position.x > .5 ? -.05 : .05))), y: parent.position.y}};
    }
  }
  return born;
}

// A young one fed recently keeps growing; when grown it leaves the water (or
// wherever it lived) and the grown animal appears in its own living space.
function updateGrowth(s, seconds) {
  const added = [], removed = [];
  for (const o of [...s.organisms]) {
    const rule = growth[o.speciesId];
    if (!rule) continue;
    if (o.lastSuccessfulFeedingAt !== null && o.lastSuccessfulFeedingAt !== undefined && s.simulationTime - o.lastSuccessfulFeedingAt <= config.recentMealSeconds) o.growSeconds = (o.growSeconds || 0) + seconds;
    if ((o.growSeconds || 0) < rule.seconds) continue;
    const zone = placementConfig.zones[speciesProfiles[rule.into].zone];
    const at = {x: Math.min(zone.right - .02, Math.max(zone.left + .02, o.position.x)), y: (zone.top + zone.bottom) / 2};
    const note = {mode: 'metamorphosis', fromSpeciesId: o.speciesId, intoSpeciesId: rule.into};
    removeOrganism(s, o.instanceId, 'life_stage_exit', note);
    removed.push(o.instanceId);
    const grown = addOrganism(s, rule.into, at, 'reproduction', note);
    if (grown) { added.push(grown); (s.chapter.grown ??= []).push({speciesId: rule.into, at: s.simulationTime}); }
  }
  return {added, removed};
}

// Invaders (stage.boss): one after each of the first stars, announced
// warningSeconds before, in their own living space. Each eats the nearest
// native animal it preys on every bossEatSeconds until tapped out.
export const activeBoss = c => (c.bosses || []).find(b => b.defeatedAt === null && b.instanceId) || null;
export const bossWarning = c => (c.bosses || []).find(b => !b.instanceId) || null;
function updateBoss(s) {
  const c = s.chapter, plan = stageById[c.stageId].boss, out = {added: [], removed: [], ate: []};
  if (!plan) return out;
  c.bosses ??= [];
  const time = s.simulationTime, next = c.bosses.length;
  if (next < plan.species.length && c.seeds > next && !activeBoss(c) && !bossWarning(c))
    c.bosses.push({speciesId: plan.species[next], need: plan.taps, taps: 0, instanceId: null, startsAt: time + config.warningSeconds, appearedAt: null, eaten: 0, defeatedAt: null, reported: false});
  const coming = bossWarning(c);
  if (coming && time >= coming.startsAt) {
    const zone = placementConfig.zones[speciesProfiles[coming.speciesId].zone];
    const boss = addOrganism(s, coming.speciesId, {x: (zone.left + zone.right) / 2, y: (zone.top + zone.bottom) / 2}, 'invasion');
    if (boss) { coming.instanceId = boss.instanceId; coming.appearedAt = time; coming.nextEatAt = time + config.bossEatSeconds; out.added.push(boss); }
  }
  const active = activeBoss(c);
  if (active && time >= active.nextEatAt) {
    active.nextEatAt = time + config.bossEatSeconds;
    const me = s.organisms.find(o => o.instanceId === active.instanceId);
    const prey = new Set(invaderPrey[active.speciesId] || []);
    const target = s.organisms.filter(o => prey.has(o.speciesId)).sort((a, b) => Math.hypot(a.position.x - me.position.x, a.position.y - me.position.y) - Math.hypot(b.position.x - me.position.x, b.position.y - me.position.y))[0];
    if (target) {
      removeOrganism(s, target.instanceId, 'predation', {consumerSpeciesId: active.speciesId});
      active.eaten++; out.removed.push(target.instanceId); out.ate.push({bossSpeciesId: active.speciesId, speciesId: target.speciesId});
    }
  }
  return out;
}
// One tap on the invader. Tapped enough, it leaves the water.
export function hitBoss(s) {
  const c = s.chapter, active = c && activeBoss(c);
  if (!active) return {ok: false};
  active.taps++;
  if (active.taps < active.need) return {ok: true, done: false, left: active.need - active.taps};
  active.defeatedAt = s.simulationTime;
  removeOrganism(s, active.instanceId, 'invader_removed');
  return {ok: true, done: true, left: 0, removedId: active.instanceId, boss: active};
}
export const bossReport = s => (s.chapter.bosses || []).find(b => b.defeatedAt !== null && !b.reported) || null;

// A people-made crisis that asks how to stop it before cleaning up: the open
// record while no right choice has been made.
export function crisisChoice(s) {
  const record = s.chapter && openCrisis(s.chapter), crisis = record && crises[record.kind];
  return record && record.startedAt !== null && !record.solved && crisis?.choices ? {record, crisis} : null;
}
export function chooseCrisisAction(s, index) {
  const open = crisisChoice(s), choice = open?.crisis.choices[index];
  if (!choice) return {ok: false};
  open.record.tries++;
  if (choice.right) open.record.solved = true;
  return {ok: Boolean(choice.right), why: choice.why};
}
