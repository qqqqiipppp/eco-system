import { advanceManagement, producerRecoveryMultiplier } from './management.js';
import { relationsByConsumer, relationFor } from '../../data/food-relations.js';
import { ecologyConfig, feedingConfig } from '../../data/ecology-config.js';
import { isPositionAllowed } from './placement.js';
import { hasFoodStock, consumeFoodStock, recoverFoodStock } from './food-resources.js';
import { updateProducerGrowth, animalActivity } from './environment.js';
import {removeOrganism} from './lifecycle.js';
import {updateSurvival,recoverSurvival,survivalActivity,updateReproduction,updateReplenishment} from './population.js';
import {updateLifespans} from './lifespan.js';
import {updateDecomposition,decompositionMultiplier} from './decomposition.js';
import {satietySeconds} from '../../data/population-config.js';
import {updateDevelopment,canFeed,developmentActivity} from './development.js';
import {updateEnvironmentEvents,captureEnvironmentImpact,observeEnvironmentImpact,currentEnvironmentEvent} from './environment-events.js';
import {preyAccessible} from './prey-access.js';
import {placementConfig,speciesProfiles} from '../../data/interaction-config.js';

const distance = (a, b) => Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y);
// A leap (feedingConfig.reach): prey just below the hunter's own space (a
// frog's at the water's edge, a fish come up near the surface) is taken from
// the nearest spot of that space, the hunter never leaving it.
function leapSpot(instance, target, layout) {
  const reach = feedingConfig[instance.speciesId].reach;
  if (!reach || isPositionAllowed(instance.speciesId, target.position, layout)) return null;
  const zone = placementConfig.zones[speciesProfiles[instance.speciesId].zone], clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  if (target.position.y <= zone.bottom) return null;
  const spot = {x: clamp(target.position.x, zone.left, zone.right), y: clamp(target.position.y, zone.top, zone.bottom)};
  return Math.hypot(spot.x - target.position.x, spot.y - target.position.y) <= reach && isPositionAllowed(instance.speciesId, spot, layout) ? spot : null;
}

// Pursuit moves in a straight line. A valid destination alone does not make
// that route usable: reject UI obstacles expanded by the animal's footprint.
// Open intervals match placement's strict rectangle-overlap rule (edge contact is allowed).
function clearApproach(instance, target, layout) {
  const footprint = layout.footprints[instance.speciesId];
  return layout.blockedRects.every(rect => {
    let enter = 0, leave = 1;
    for (const [axis, low, high] of [
      ['x', rect.left - footprint.halfWidth, rect.right + footprint.halfWidth],
      ['y', rect.top - footprint.below, rect.bottom + footprint.above],
    ]) {
      const start = instance.position[axis], delta = target.position[axis] - start;
      if (delta === 0) {
        if (start <= low || start >= high) return true;
      } else {
        const a = (low - start) / delta, b = (high - start) / delta;
        enter = Math.max(enter, Math.min(a, b));
        leave = Math.min(leave, Math.max(a, b));
        if (enter >= leave) return true;
      }
    }
    return enter >= leave;
  });
}

/** Low-frequency decisions plus lightweight pursuit movement. No DOM or timers.
 * All time is active simulation time; hidden tabs cannot accumulate hunger.
 */
// The optional switch is a test isolation boundary. The student main always
// uses the default; no URL option, saved flag or student toggle installs it.
export function createFeedingSystem(initialTime = 0,{environmentEventsEnabled=true}={}) {
  let accumulator = 0;
  let simulationTime = initialTime;
  let indexed = false;
  let byId = new Map();
  let bySpecies = new Map();
  const timing = new Map();
  const diagnostics = { ticks: 0, searches: 0, candidateChecks: 0, plantMeals: 0, predations: 0 };

  function rebuildIndex(state) {
    indexed=true;
    byId = new Map();
    bySpecies = new Map();
    for (const instance of state.organisms) {
      byId.set(instance.instanceId, instance);
      if (!bySpecies.has(instance.speciesId)) bySpecies.set(instance.speciesId, []);
      bySpecies.get(instance.speciesId).push(instance);
    }
    for (const id of timing.keys()) if (!byId.has(id)) timing.delete(id);
  }
  function clockFor(instance) {
    if (!timing.has(instance.instanceId)) timing.set(instance.instanceId, instance.feedingClock || { retryAt: 0, eatRemaining: 0, pursuitSeconds: 0, shortage: false });
    instance.feedingClock=timing.get(instance.instanceId);
    return instance.feedingClock;
  }
  function availableTarget(instance) {
    const target = byId.get(instance.targetInstanceId);
    const relation=target&&relationFor(target.speciesId,instance.speciesId);
    return relation && hasFoodStock(target,relation) && preyAccessible(target,simulationTime) ? target : null;
  }
  function returnToWander(instance, clock, shortage = false) {
    instance.behaviorState = 'wander';
    instance.targetInstanceId = null;
    clock.retryAt = simulationTime + ecologyConfig.searchRetrySeconds;
    clock.shortage = shortage;
    clock.pursuitSeconds = 0;
  }
  function findFood(instance, layout) {
    diagnostics.searches += 1;
    let nearest = null;
    let nearestDistance = feedingConfig[instance.speciesId].searchRadius;
    for (const relation of relationsByConsumer.get(instance.speciesId) || []) {
      const speciesId=relation.sourceSpeciesId;
      for (const candidate of bySpecies.get(speciesId) || []) {
        diagnostics.candidateChecks += 1;
        if (!byId.has(candidate.instanceId) || candidate.instanceId===instance.instanceId || !hasFoodStock(candidate,relation) || !preyAccessible(candidate,simulationTime)) continue;
        // Screen constraints only: skip goals this animal cannot stand at.
        if (!isPositionAllowed(instance.speciesId, candidate.position, layout) && !leapSpot(instance, candidate, layout)) continue;
        if (!clearApproach(instance, candidate, layout)) continue;
        const separation = distance(instance, candidate);
        if (separation <= nearestDistance) { nearest = candidate; nearestDistance = separation; }
      }
    }
    return nearest;
  }

  // Explicit small state machine. No feeding decision is made in rendering code.
  const handlers = {
    wander(instance, clock) {
      if (instance.hunger >= feedingConfig[instance.speciesId].hungryAt && simulationTime >= clock.retryAt) instance.behaviorState = 'searchFood';
    },
    searchFood(instance, clock, context) {
      const target = findFood(instance, context.layout);
      if (!target) { returnToWander(instance, clock, true); return; }
      instance.targetInstanceId = target.instanceId;
      instance.behaviorState = 'moveToFood';
      clock.pursuitSeconds = 0;
      clock.shortage = false;
    },
    moveToFood(instance, clock, context) {
      const target = availableTarget(instance);
      clock.pursuitSeconds += ecologyConfig.tickSeconds;
      const config=feedingConfig[instance.speciesId];
      if (!target || clock.pursuitSeconds > (config.maxPursuitSeconds??ecologyConfig.maxPursuitSeconds) || config.huntMode==='ambush'&&distance(instance,target)>config.searchRadius) {
        returnToWander(instance, clock, true);
      } else if (distance(instance, target) <= (leapSpot(instance, target, context.layout) ? config.reach : ecologyConfig.arrivalDistance)) {
        instance.behaviorState = 'eat';
        clock.eatRemaining = ecologyConfig.eatSeconds;
      }
    },
    eat(instance, clock, context) {
      const target = availableTarget(instance);
      if (!target) { returnToWander(instance, clock, true); return; }
      // An ambush has no pursuit allowance: prey leaving its capture radius
      // during the bite must escape, just as during moveToFood.
      const config = feedingConfig[instance.speciesId];
      if (config.huntMode === 'ambush' && distance(instance, target) > config.searchRadius) {
        returnToWander(instance, clock, true);
        return;
      }
      // Live prey can move away while eating. Re-approach instead of remote eating
      // (a leap takes it from as far as the hunter's reach).
      if (distance(instance, target) > (leapSpot(instance, target, context.layout) ? config.reach : ecologyConfig.arrivalDistance * 1.3)) {
        instance.behaviorState = 'moveToFood';
        return;
      }
      clock.eatRemaining -= ecologyConfig.tickSeconds;
      if (clock.eatRemaining > 0) return;
      const relation=relationFor(target.speciesId,instance.speciesId);
      if (relation.feedingMode==='resource') {
        if (!consumeFoodStock(target,relation)) { returnToWander(instance, clock, true); return; }
        diagnostics.plantMeals += 1;
      } else {
        // Synchronous deletion from both state and index prevents double predation.
        const index = context.state.organisms.findIndex(item => item.instanceId === target.instanceId);
        if (index < 0) { returnToWander(instance, clock, true); return; }
        removeOrganism(context.state,target.instanceId,'predation',{consumerSpeciesId:instance.speciesId});
        byId.delete(target.instanceId);
        timing.delete(target.instanceId);
        context.result.removedIds.push(target.instanceId);
        diagnostics.predations += 1;
      }
      context.result.feedingEvents.push({ relationId:relation.relationId,foodPart:relation.foodPart,consumerSpeciesId: instance.speciesId, foodSpeciesId: target.speciesId, consumerInstanceId: instance.instanceId, foodInstanceId: target.instanceId });
      instance.hunger = Math.max(0, instance.hunger - feedingConfig[instance.speciesId].mealRelief);
      instance.lastSuccessfulFeedingAt = simulationTime;
      // A chapter stage is a few minutes long: its predators stay full for a
      // shorter time (chapter.predatorSatiety), so a hunt is seen in a stage.
      if(relation.feedingMode==='predation')instance.satietyUntil=simulationTime+(satietySeconds[instance.speciesId]||0)*(context.state.chapter?.predatorSatiety?.[instance.speciesId]??1);
      instance.foodShortageDuration = 0;
      recoverSurvival(instance);
      returnToWander(instance, clock);
    },
  };

  function tick(state, layout, result) {
    diagnostics.ticks += 1;
    simulationTime += ecologyConfig.tickSeconds;
    advanceManagement(state, ecologyConfig.tickSeconds);
    const environmentSample=environmentEventsEnabled&&(currentEnvironmentEvent(state)||state.simulationTime>=state.environmentEvents.nextAt)?captureEnvironmentImpact(state):null;
    if(environmentEventsEnabled)updateEnvironmentEvents(state);
    updateDecomposition(state,ecologyConfig.tickSeconds,result.visualWork);
    const recoveryMultiplier = producerRecoveryMultiplier(state)*decompositionMultiplier(state)*(state.chapter?.foodRecovery??1);
    rebuildIndex(state);
    for (const instance of state.organisms) {
      updateProducerGrowth(instance, ecologyConfig.tickSeconds, state.environment, recoveryMultiplier);
      recoverFoodStock(instance, ecologyConfig.tickSeconds, state.environment, recoveryMultiplier);
    }
    // Snapshot iteration: predation may splice the live state during this tick.
    for (const instance of [...byId.values()]) {
      const config = feedingConfig[instance.speciesId];
      if (!config || !byId.has(instance.instanceId)) continue;
      // The short nursery phase omits nursing. It cannot grant indefinite food.
      if(!canFeed(instance)){
        if(simulationTime>=instance.acclimationUntil){
          instance.hunger=Math.min(1,instance.hunger+config.hungerPerSecond*ecologyConfig.tickSeconds);
          if(instance.hunger>=config.hungryAt)instance.foodShortageDuration+=ecologyConfig.tickSeconds;
        }
        continue;
      }
      const clock = clockFor(instance);
      if(simulationTime>=instance.satietyUntil)instance.hunger = Math.min(1, instance.hunger + config.hungerPerSecond * ecologyConfig.tickSeconds);
      if (clock.shortage) instance.foodShortageDuration += ecologyConfig.tickSeconds;
      handlers[instance.behaviorState](instance, clock, { state, layout, result });
    }
    const starved=updateSurvival(state,ecologyConfig.tickSeconds);
    for(const id of starved){byId.delete(id);timing.delete(id);result.removedIds.push(id);}
    const ended=updateLifespans(state,ecologyConfig.tickSeconds);
    for(const id of ended){byId.delete(id);timing.delete(id);result.removedIds.push(id);}
    result.developmentChanges=updateDevelopment(state,ecologyConfig.tickSeconds);
    if(environmentSample)observeEnvironmentImpact(state,environmentSample,ecologyConfig.tickSeconds);
    // Other predators may have targeted the same prey. Clear stale IDs now.
    for (const instance of state.organisms) {
      if (instance.targetInstanceId && !byId.has(instance.targetInstanceId)) returnToWander(instance, clockFor(instance), true);
    }
    result.added=[...updateReproduction(state,ecologyConfig.tickSeconds,layout),...updateReplenishment(state,ecologyConfig.tickSeconds,layout)];
    result.updated = state.organisms;
    advanceGoalInquiry(state,result.feedingEvents);
    result.ticked = true;
  }

  function move(instance, dt, layout) {
    if(feedingConfig[instance.speciesId].huntMode==='ambush')return false;
    const target = availableTarget(instance);
    if (!target) return false;
    // Prey out of reach of the hunter's space: go to the nearest spot of it.
    const spot = leapSpot(instance, target, layout), goal = spot ? {position: spot} : target;
    const separation = distance(instance, goal);
    if (separation <= ecologyConfig.arrivalDistance * 0.7) return false;
    const step = Math.min(feedingConfig[instance.speciesId].speed * dt * survivalActivity(instance) * developmentActivity(instance), separation);
    const dx = (goal.position.x - instance.position.x) / separation * step;
    const dy = (goal.position.y - instance.position.y) / separation * step;
    const position = { x: instance.position.x + dx, y: instance.position.y + dy };
    if (!isPositionAllowed(instance.speciesId, position, layout)) return false;
    instance.position = position;
    if (Math.abs(dx) > 0.00001) instance.direction = dx < 0 ? -1 : 1;
    return true;
  }

  return {
    update(state, deltaSeconds, layout) {
      const dt = Math.min(Math.max(deltaSeconds, 0), 0.1);
      const result = { moved: [], updated: [], added:[], removedIds: [], feedingEvents: [], developmentChanges:[], ticked: false,visualWork:{} };
      accumulator += dt;
      if (accumulator + 1e-9 >= ecologyConfig.tickSeconds) {
        accumulator -= ecologyConfig.tickSeconds;
        tick(state, layout, result);
      }
      if(!indexed)rebuildIndex(state);
      const activity = animalActivity(state.environment);
      for (const instance of state.organisms) {
        if (instance.behaviorState === 'moveToFood' && move(instance, dt * activity, layout)) result.moved.push({ instance, direction: instance.direction });
      }
      return result;
    },
    getDiagnostics: () => ({ ...diagnostics }),
    forget(ids){for(const id of ids){byId.delete(id);timing.delete(id);}},
  };
}
import {advanceGoalInquiry} from './learning-goals.js';
