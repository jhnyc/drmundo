import assert from 'node:assert/strict';
import test from 'node:test';
import { castPrimaryAbility, createPlayerState, resetRoundState } from '../server/actions.js';
import { buildStateSnapshot, stepRoomSimulation } from '../server/simulation.js';
import type { GameRoom } from '../server/types.js';
import { getChampionConfig } from '../shared/champions/index.js';
import { DT } from '../shared/constants.js';
import type { ChampionId } from '../shared/types.js';

function createMirrorRoom(championId: ChampionId = 'drmundo', p1IsBot = false): GameRoom {
  const room: GameRoom = {
    id: 'TEST01',
    passcode: '',
    championId,
    state: 'playing',
    round: 1,
    matchTime: 0,
    countdownTimer: 0,
    lastBroadcastCountdownSec: -1,
    roundEndTimer: 0,
    nextProjId: 1,
    nextZoneId: 1,
    botEnabled: p1IsBot,
    botDifficulty: 'challenger',
    settings: { bestOf: 3, cooldownMode: 'fast' },
    clients: [],
    players: [
      createPlayerState(0, 'Blue', ['flash', 'ghost'], false, championId),
      createPlayerState(1, 'Red', ['flash', 'ghost'], p1IsBot, championId)
    ],
    projectiles: [],
    groundZones: [],
    events: []
  };
  resetRoundState(room);
  return room;
}

test('Dr. Mundo 1v1 mirror Q windup, launch, hit, slow, HP refund, and kill parity', () => {
  const room = createMirrorRoom('drmundo');
  const p0 = room.players[0]!;
  const p1 = room.players[1]!;
  const mundo = getChampionConfig('drmundo');

  assert.equal(p0.hp, mundo.stats.maxHp);
  assert.equal(p1.hp, mundo.stats.maxHp);
  if (mundo.q.archetype !== 'linear_projectile') throw new Error('Expected linear projectile');

  castPrimaryAbility(room, p0, p1.x, p1.z);
  assert.equal(p0.stats.abilitiesCast, 1);
  assert.equal(p0.hp, mundo.stats.maxHp - mundo.q.hpCost);
  assert.equal(room.events.some((e) => e.type === 'q_windup'), true);

  let hitFound = false;
  for (let tick = 0; tick < 120; tick++) {
    stepRoomSimulation(room, DT);
    if (room.events.some((e) => e.type === 'q_hit')) {
      hitFound = true;
      break;
    }
  }

  assert.equal(hitFound, true, 'Cleaver should hit stationary opponent');
  assert.equal(p0.stats.abilitiesHit, 1);
  assert.ok(p1.hp < mundo.stats.maxHp, 'Victim HP should drop on hit');
  assert.ok(p1.slowTimer > 0, 'Victim should be slowed after hit');
  assert.ok(p0.hp >= mundo.stats.maxHp - 5, 'Attacker should be refunded 50 HP on hit');

  p0.qCd = 0;
  p0.castTimer = 0;
  p1.hp = 100;
  room.events = [];
  castPrimaryAbility(room, p0, p1.x, p1.z);
  for (let tick = 0; tick < 120; tick++) {
    stepRoomSimulation(room, DT);
    if (room.events.some((e) => e.type === 'round_kill')) break;
  }

  assert.equal(p1.alive, false);
  assert.equal(p0.score, 1);
  assert.equal(room.state, 'round_end');
});

test("Cho'Gath 1v1 mirror Q Rupture casts across center line, telegraphs, erupts, knocks airborne, and respects range clamp", () => {
  const room = createMirrorRoom('chogath');
  const p0 = room.players[0]!;
  const p1 = room.players[1]!;
  const chogath = getChampionConfig('chogath');

  assert.equal(chogath.q.archetype, 'delayed_ground_aoe');
  if (chogath.q.archetype !== 'delayed_ground_aoe') return;

  assert.equal(p0.hp, chogath.stats.maxHp);
  assert.equal(p1.hp, chogath.stats.maxHp);

  castPrimaryAbility(room, p0, p1.x, p1.z);
  assert.equal(p0.stats.abilitiesCast, 1);
  assert.equal(p0.hp, chogath.stats.maxHp, 'ChoGath Q has no HP cost');

  for (let i = 0; i < 18; i++) {
    stepRoomSimulation(room, DT);
  }
  const spawnEv = room.events.find((e) => e.type === 'zone_spawn');
  assert.ok(spawnEv && spawnEv.type === 'zone_spawn', 'Ground zone should spawn after castTime');
  assert.equal(room.groundZones.length, 1);
  assert.equal(spawnEv.championId, 'chogath');

  const snapDuringTelegraph = buildStateSnapshot(room);
  assert.equal(snapDuringTelegraph.type, 'state_snapshot');
  if (snapDuringTelegraph.type === 'state_snapshot') {
    assert.equal(snapDuringTelegraph.groundZones.length, 1);
    assert.equal(snapDuringTelegraph.players[0]?.championId, 'chogath');
    assert.equal(snapDuringTelegraph.players[1]?.championId, 'chogath');
  }

  for (let i = 0; i < 45; i++) {
    stepRoomSimulation(room, DT);
  }

  const eruptEv = room.events.find((e) => e.type === 'zone_erupt');
  const hitEv = room.events.find((e) => e.type === 'q_hit');
  assert.ok(eruptEv && eruptEv.type === 'zone_erupt');
  assert.equal(eruptEv.hitVictim, true);
  assert.ok(hitEv && hitEv.type === 'q_hit');
  assert.equal(hitEv.attackerChampionId, 'chogath');
  assert.ok(hitEv.damage >= chogath.q.damage.flatMin);
  assert.ok(p1.knockupTimer > 0.5, 'Victim should be knocked airborne');
  assert.ok(p1.slowTimer > 1.0, 'Victim should be slowed after Rupture');

  const pinnedX = p1.x;
  const pinnedZ = p1.z;
  p1.targetX = p1.x + 150;
  p1.targetZ = p1.z + 150;
  stepRoomSimulation(room, DT);
  assert.equal(p1.x, pinnedX);
  assert.equal(p1.z, pinnedZ);

  p0.qCd = 0;
  p0.castTimer = 0;
  room.events = [];
  castPrimaryAbility(room, p0, p0.x + 5000, p0.z);
  for (let i = 0; i < 18; i++) {
    stepRoomSimulation(room, DT);
  }
  const clampedZone = room.groundZones[0];
  assert.ok(clampedZone, 'Clamped zone should spawn');
  const distFromCaster = Math.hypot(clampedZone.x - p0.x, clampedZone.z - p0.z);
  assert.ok(distFromCaster <= chogath.q.range + 1, 'Rupture target must clamp to range');
});

test("Bot AI actively dodges out of Rupture ground zone in Cho'Gath mirror", () => {
  const room = createMirrorRoom('chogath', true);
  const bot = room.players[1]!;
  const startX = bot.x;
  const startZ = bot.z;

  room.groundZones.push({
    id: 99,
    ownerSlot: 0,
    championId: 'chogath',
    x: startX,
    z: startZ,
    radius: 175,
    remaining: 0.625,
    duration: 0.625,
    damageFlatMin: 310,
    damagePercentCurrentHp: 0.08,
    knockupDuration: 0.85,
    slowPercent: 0.5,
    slowDuration: 1.5,
    refundOnHit: 0
  });

  for (let i = 0; i < 40; i++) {
    stepRoomSimulation(room, DT);
  }

  const distFromZone = Math.hypot(bot.x - startX, bot.z - startZ);
  assert.ok(distFromZone > 100, `Bot should move away from Rupture (moved ${distFromZone.toFixed(1)})`);
});

test("Vel'Koz Q Plasma Fission supports buffered Q2 recast, 90° split, off-axis hit, max-range split, and bot recast", () => {
  const room = createMirrorRoom('velkoz');
  const p0 = room.players[0]!;
  const p1 = room.players[1]!;
  const velkoz = getChampionConfig('velkoz');

  assert.equal(velkoz.q.archetype, 'split_projectile');
  if (velkoz.q.archetype !== 'split_projectile') return;

  // Position p1 off-axis so primary bolt along +X misses p1, but perpendicular split hits p1
  p0.x = -200;
  p0.z = -200;
  p0.targetX = -200;
  p0.targetZ = -200;
  p1.x = 200;
  p1.z = 120;
  p1.targetX = 200;
  p1.targetZ = 120;

  castPrimaryAbility(room, p0, 200, -200); // aim straight along +X
  assert.equal(p0.stats.abilitiesCast, 1);

  for (let i = 0; i < 18; i++) {
    stepRoomSimulation(room, DT);
  }
  assert.equal(room.projectiles.length, 1, 'Primary plasma bolt should be in flight');
  assert.equal(room.projectiles[0].kind, 'primary');

  const snapActive = buildStateSnapshot(room);
  if (snapActive.type === 'state_snapshot') {
    assert.equal(snapActive.players[0]?.qRecastActive, true);
    assert.equal(snapActive.projectiles[0]?.kind, 'primary');
  }

  // Early Q2 recast during 0.25s lockout buffers split
  castPrimaryAbility(room, p0, 200, -200);
  assert.equal(room.projectiles[0].queuedSplit, true);

  for (let i = 0; i < 18; i++) {
    stepRoomSimulation(room, DT);
  }
  const splitEv = room.events.find((e) => e.type === 'q_split');
  assert.ok(splitEv && splitEv.type === 'q_split', 'Primary bolt should split after recastDelay');
  assert.equal(splitEv.splitProjIds.length, 2);

  // Step until perpendicular split bolt hits off-axis p1
  for (let i = 0; i < 30; i++) {
    stepRoomSimulation(room, DT);
  }
  const hitEv = room.events.find((e) => e.type === 'q_hit');
  assert.ok(hitEv && hitEv.type === 'q_hit', 'Split bolt should hit off-axis opponent');
  assert.equal(hitEv.attackerChampionId, 'velkoz');
  assert.ok(p1.slowTimer > 1.0, 'VelKoz Q should apply 70% slow');

  // Verify max-range auto-split
  const room2 = createMirrorRoom('velkoz');
  const q0 = room2.players[0]!;
  const q1 = room2.players[1]!;
  q0.x = -350;
  q0.z = -350;
  q0.targetX = -350;
  q0.targetZ = -350;
  q1.x = 500;
  q1.z = 500;
  q1.targetX = 500;
  q1.targetZ = 500;
  castPrimaryAbility(room2, q0, -350, 500);
  for (let i = 0; i < 75; i++) {
    stepRoomSimulation(room2, DT);
    if (room2.events.some((e) => e.type === 'q_split')) break;
  }
  assert.equal(
    room2.events.some((e) => e.type === 'q_split'),
    true,
    'Primary bolt must auto-split at max range'
  );

  // Verify Bot AI executes Q2 geometry recast when bolt crosses opponent perpendicular plane
  const botRoom = createMirrorRoom('velkoz', true);
  const bot = botRoom.players[1]!;
  const opp = botRoom.players[0]!;
  opp.x = -300;
  opp.z = 120;
  opp.targetX = -300;
  opp.targetZ = 120;
  botRoom.projectiles.push({
    id: 777,
    ownerSlot: 1,
    championId: 'velkoz',
    kind: 'primary',
    canSplit: true,
    age: 0.3,
    recastDelay: 0.25,
    queuedSplit: false,
    splitRange: 1100,
    splitSpeed: 2100,
    splitRadius: 45,
    x: -300,
    z: -120,
    startX: 200,
    startZ: -120,
    dirX: -1,
    dirZ: 0,
    speed: 1300,
    maxRange: 1100,
    radius: 50,
    damageFlatMin: 275,
    damagePercentCurrentHp: 0.1,
    slowPercent: 0.7,
    slowDuration: 1.6,
    refundOnHit: 0
  });
  stepRoomSimulation(botRoom, DT);
  assert.equal(
    botRoom.events.some((e) => e.type === 'q_split'),
    true,
    'VelKoz bot should snap-split Q2 on perpendicular alignment'
  );
});
