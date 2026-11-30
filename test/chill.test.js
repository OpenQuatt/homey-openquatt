'use strict';

require('./helpers/require-homey');

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  slotEntityName, slotEntityId, parseSlotEntityId, pairedChills, chillStatus, activity, tankState,
} = require('../lib/chill');
const ChillDevice = require('../drivers/chill/device');
const ChillDriver = require('../drivers/chill/driver');
const OpenQuattDevice = require('../drivers/openquatt/device');
const widgetApi = require('../widgets/openquatt-chill/api');

const PEER = 'a0b1c2d3e4f5';

// An entity as the controller device stores it: { name, state, value }.
const entity = (value, state = typeof value === 'string' ? value : null) => ({ name: null, state, value });

function slotEntities(slot, overrides = {}) {
  const values = {
    enabled: true,
    peer: PEER,
    label: 'Zolder',
    link: 'connected',
    mode: 'verwarmen',
    target: 22,
    fan: 'hoog',
    command: 'heat',
    blocked: 'geen',
    running: true,
    fault: false,
    tank: 'ok',
    room: 18.4,
    humidity: 47,
    waterIn: 25.5,
    waterOut: 19,
    ...overrides,
  };
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [slotEntityId(slot, key), entity(value)]));
}

function fakeController({ id = 'oq1', available = true, entities = slotEntities(1) } = {}) {
  const controller = {
    entities,
    available,
    sent: [],
    listeners: new Set(),
    getData: () => ({ id }),
    getAvailable() { return this.available; },
    subscribe(listener) {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    },
    getEntity(entityId) { return this.entities[entityId] || null; },
    getChills() { return pairedChills(this.entities); },
    emit(event) {
      for (const listener of [...this.listeners]) listener(event);
    },
    frame(entityId, frame) {
      this.entities[entityId] = frame;
      this.emit({ type: 'entity', id: entityId, entity: frame });
    },
  };
  controller.client = {
    setSelect: async (name, option) => { controller.sent.push(['select', name, option]); },
    setNumber: async (name, value) => { controller.sent.push(['number', name, value]); },
  };
  return controller;
}

// Builds a Chill device around the prototype with a fake Homey, then runs onInit.
async function makeChill({ controllers = [fakeController()], store = {} } = {}) {
  const device = Object.create(ChillDevice.prototype);
  Object.assign(device, {
    capabilityValues: {},
    store: { ...store },
    triggered: [],
    listeners: {},
    available: null,
    warning: null,
    intervals: [],
    timers: [],
  });
  device.homey = {
    __: (key, tokens) => (tokens ? `${key}:${JSON.stringify(tokens)}` : key),
    setInterval: fn => device.intervals.push(fn),
    clearInterval: () => {},
    setTimeout: fn => device.timers.push(fn),
    clearTimeout: () => {},
    drivers: { getDriver: () => ({ getDevices: () => controllers }) },
    flow: {
      getDeviceTriggerCard: id => ({
        trigger: (dev, tokens) => {
          device.triggered.push(tokens ? { id, tokens } : { id });
          return Promise.resolve();
        },
      }),
    },
  };
  device.getData = () => ({ id: `oq1:${PEER}`, controller: 'oq1', peer: PEER });
  device.getName = () => 'Zolder';
  device.getStoreValue = key => device.store[key];
  device.setStoreValue = async (key, value) => { device.store[key] = value; };
  device.registerCapabilityListener = (capability, listener) => { device.listeners[capability] = listener; };
  device.hasCapability = () => true;
  device.getCapabilityValue = capability => (capability in device.capabilityValues ? device.capabilityValues[capability] : null);
  device.setCapabilityValue = async (capability, value) => { device.capabilityValues[capability] = value; };
  device.setAvailable = async () => { device.available = true; };
  device.setUnavailable = async message => { device.available = message; };
  device.getAvailable = () => device.available === true;
  device.setWarning = async message => { device.warning = message; };
  device.unsetWarning = async () => { device.warning = null; };
  await device.onInit();
  return device;
}

test('slot entities map to the names the REST routes use and the ids frames carry', () => {
  assert.equal(slotEntityName(1, 'mode'), 'Chill 1 handmatige modus');
  assert.equal(slotEntityId(1, 'mode'), 'select-chill_1_handmatige_modus');
  assert.equal(slotEntityId(2, 'waterIn'), 'sensor-chill_2_water-in__gemeten_');
  assert.equal(slotEntityId(1, 'room'), 'sensor-chill_1_ruimte__gemeten_');
  assert.equal(slotEntityId(1, 'peer'), 'text-chill_1_controller-id');
  assert.deepEqual(parseSlotEntityId('number-chill_7_doeltemperatuur'), { slot: 7, key: 'target' });
  assert.deepEqual(parseSlotEntityId('sensor-chill_2_water-uit__gemeten_'), { slot: 2, key: 'waterOut' });
  // Same name, other domain, or an entity this app does not use.
  assert.equal(parseSlotEntityId('sensor-chill_1_handmatige_modus'), null);
  assert.equal(parseSlotEntityId('switch-chill_1_doorstroomtest'), null);
  assert.equal(parseSlotEntityId('sensor-chills_geconfigureerd'), null);
  assert.equal(parseSlotEntityId(undefined), null);
});

test('only enabled slots with a controller id count as paired, in slot order', () => {
  const entities = {
    ...slotEntities(2, { peer: 'bbbbbbbbbbbb', label: '' }),
    ...slotEntities(1),
    ...slotEntities(3, { enabled: false, peer: 'cccccccccccc' }),
    ...slotEntities(4, { peer: '  ' }),
  };
  assert.deepEqual(pairedChills(entities), [
    { slot: 1, peer: PEER, label: 'Zolder' },
    { slot: 2, peer: 'bbbbbbbbbbbb', label: '' },
  ]);
  assert.deepEqual(pairedChills(undefined), []);
});

test('the status puts connection, fault and block before what the unit was told to do', () => {
  const base = {
    link: 'connected', fault: false, blocked: 'geen', command: 'heat',
  };
  assert.deepEqual(chillStatus(base), { key: 'heating' });
  assert.deepEqual(chillStatus({ ...base, command: 'cool' }), { key: 'cooling' });
  assert.deepEqual(chillStatus({ ...base, command: 'off' }), { key: 'off' });
  assert.deepEqual(chillStatus({ ...base, blocked: 'water te koud' }), { key: 'blocked', reason: 'water te koud' });
  assert.deepEqual(chillStatus({ ...base, blocked: 'water te koud', fault: true }), { key: 'fault' });
  assert.deepEqual(chillStatus({ ...base, fault: true, link: 'connecting' }), { key: 'offline' });
  assert.deepEqual(chillStatus({}), { key: 'offline' });
  assert.equal(activity('heat'), 'heating');
  assert.equal(activity(undefined), 'off');
  assert.equal(tankState('missing'), 'missing');
  assert.equal(tankState('unknown'), null);
});

test('a Chill takes over its slot from the controller it rides on', async () => {
  const device = await makeChill();
  assert.equal(device.available, true);
  assert.equal(device.store.slot, 1);
  assert.equal(device.store.lastMode, 'heat');
  assert.deepEqual(device.capabilityValues, {
    thermostat_mode: 'heat',
    onoff: true,
    target_temperature: 22,
    measure_temperature: 18.4,
    measure_humidity: 47,
    'measure_temperature.water_in': 25.5,
    'measure_temperature.water_out': 19,
    oq_chill_fan: 'high',
    oq_chill_compressor: true,
    alarm_generic: false,
    oq_chill_water_tank: 'ok',
    oq_chill_status: 'chill.status.heating',
  });
  assert.equal(device.warning, null);
  // The first values are the baseline: nothing fires yet.
  assert.deepEqual(device.triggered, []);
  assert.equal(device.getActivity(), 'heating');
  assert.equal(device.isWaterTankOk(), true);
});

test('commands go to the slot entities through the controller client', async () => {
  const controller = fakeController();
  const device = await makeChill({ controllers: [controller] });

  await device.listeners.thermostat_mode('cool');
  await device.listeners.target_temperature(21.5);
  await device.listeners.oq_chill_fan('low');
  await device.listeners.onoff(false);
  await device.listeners.onoff(true); // back to the last mode: heating
  assert.deepEqual(controller.sent, [
    ['select', 'Chill 1 handmatige modus', 'koelen'],
    ['number', 'Chill 1 doeltemperatuur', 21.5],
    ['select', 'Chill 1 ventilatorstand', 'laag'],
    ['select', 'Chill 1 handmatige modus', 'uit'],
    ['select', 'Chill 1 handmatige modus', 'verwarmen'],
  ]);
  await assert.rejects(device.setMode('dry'), /chill.invalid_value/);
  await assert.rejects(device.setFan('turbo'), /chill.invalid_value/);
  await assert.rejects(device.setTarget('warm'), /chill.invalid_value/);

  // A unit that never chose a mode comes on in automatic.
  const fresh = await makeChill({ controllers: [fakeController({ entities: slotEntities(1, { mode: 'uit' }) })] });
  await fresh.setPower(true);
  assert.deepEqual(fresh._controller.sent, [['select', 'Chill 1 handmatige modus', 'auto']]);
});

test('updates from the controller move the capabilities and fire the triggers', async () => {
  const controller = fakeController();
  const device = await makeChill({ controllers: [controller] });

  controller.frame(slotEntityId(1, 'mode'), entity('uit'));
  assert.equal(device.capabilityValues.thermostat_mode, 'off');
  assert.equal(device.capabilityValues.onoff, false);
  assert.equal(device.store.lastMode, 'heat'); // off is never remembered as the last mode

  controller.frame(slotEntityId(1, 'command'), entity('cool'));
  controller.frame(slotEntityId(1, 'command'), entity('cool'));
  controller.frame(slotEntityId(1, 'command'), entity('off'));
  controller.frame(slotEntityId(1, 'command'), entity('heat'));
  assert.deepEqual(device.triggered.map(t => t.id), ['chill_cooling_started', 'chill_stopped', 'chill_heating_started']);

  device.triggered = [];
  controller.frame(slotEntityId(1, 'tank'), entity('full'));
  controller.frame(slotEntityId(1, 'tank'), entity('missing')); // still needs attention: no second trigger
  controller.frame(slotEntityId(1, 'tank'), entity('half'));
  controller.frame(slotEntityId(1, 'tank'), entity('unknown'));
  assert.deepEqual(device.triggered, [{ id: 'chill_water_tank_attention', tokens: { state: 'chill.tank.full' } }]);
  assert.equal(device.capabilityValues.oq_chill_water_tank, null);
  assert.equal(device.isWaterTankOk(), false);

  // A full tank across a link drop (unknown in between) fires only once.
  device.triggered = [];
  controller.frame(slotEntityId(1, 'tank'), entity('full'));
  controller.frame(slotEntityId(1, 'tank'), entity('unknown'));
  controller.frame(slotEntityId(1, 'tank'), entity('full'));
  assert.deepEqual(device.triggered.map(t => t.id), ['chill_water_tank_attention']);

  // Another slot's entities leave this unit alone.
  controller.frame(slotEntityId(2, 'room'), entity(30));
  assert.equal(device.capabilityValues.measure_temperature, 18.4);
});

test('the status shows a block, a fault or a lost connection with a warning', async () => {
  const controller = fakeController();
  const device = await makeChill({ controllers: [controller] });

  controller.frame(slotEntityId(1, 'blocked'), entity('water te koud'));
  assert.equal(device.capabilityValues.oq_chill_status, 'chill.status.blocked:{"reason":"water te koud"}');
  controller.frame(slotEntityId(1, 'fault'), entity(true));
  assert.equal(device.capabilityValues.oq_chill_status, 'chill.status.fault');
  assert.equal(device.capabilityValues.alarm_generic, true);
  controller.frame(slotEntityId(1, 'link'), entity('connecting'));
  assert.equal(device.capabilityValues.oq_chill_status, 'chill.status.offline');
  assert.equal(device.warning, 'chill.not_connected');
  assert.equal(device.available, true); // still reachable through OpenQuatt
  controller.frame(slotEntityId(1, 'link'), entity('connected'));
  assert.equal(device.warning, null);
});

test('the Chill follows its controller, a move to another slot and unpairing', async () => {
  const controller = fakeController();
  const device = await makeChill({ controllers: [controller] });

  controller.emit({ type: 'available', available: false });
  assert.equal(device.available, 'chill.controller_unreachable');
  controller.emit({ type: 'available', available: true });
  assert.equal(device.available, true);

  // Re-paired into slot 2: it follows its controller id.
  Object.assign(controller.entities, slotEntities(2, { target: 19 }));
  controller.frame(slotEntityId(1, 'enabled'), entity(false));
  assert.equal(device.store.slot, 2);
  assert.equal(device.capabilityValues.target_temperature, 19);
  await device.setTarget(20);
  assert.deepEqual(controller.sent.at(-1), ['number', 'Chill 2 doeltemperatuur', 20]);

  // Unpaired in OpenQuatt: the slot's controller id is cleared, so the unit lets go at once.
  controller.frame(slotEntityId(2, 'peer'), entity(''));
  assert.equal(device.available, 'chill.unpaired');
  assert.equal(device.store.slot, null);
  await assert.rejects(device.setMode('auto'), /chill.unavailable/);

  // The controller is removed from Homey: the unit lets go and looks for it again.
  controller.emit({ type: 'gone' });
  assert.equal(device.available, 'chill.no_controller');
  assert.equal(controller.listeners.size, 0);
});

test('a slot taken over by another unit is dropped at once and never mirrored', async () => {
  const controller = fakeController();
  const device = await makeChill({ controllers: [controller] });
  const sent = controller.sent.length;

  // Another unit is paired into slot 1.
  controller.frame(slotEntityId(1, 'peer'), entity('bbbbbbbbbbbb'));
  assert.equal(device.available, 'chill.unpaired');
  controller.frame(slotEntityId(1, 'command'), entity('cool'));
  controller.frame(slotEntityId(1, 'mode'), entity('koelen'));
  controller.frame(slotEntityId(1, 'room'), entity(25));
  assert.equal(device.capabilityValues.thermostat_mode, 'heat');
  assert.equal(device.capabilityValues.measure_temperature, 18.4);
  assert.equal(device.store.lastMode, 'heat');
  assert.deepEqual(device.triggered, []);
  await assert.rejects(device.setMode('off'), /chill.unavailable/);
  assert.equal(controller.sent.length, sent);

  // Paired again in slot 2: it comes back there.
  Object.assign(controller.entities, slotEntities(2, { mode: 'auto' }));
  controller.frame(slotEntityId(2, 'enabled'), entity(true));
  assert.equal(device.available, true);
  assert.equal(device.store.slot, 2);
  assert.equal(device.capabilityValues.thermostat_mode, 'auto');
});

test('while the controller is still replaying, a unit keeps its last slot until the settle time', async () => {
  // App start: the controller is connected, but its slot entities have not been replayed yet.
  const controller = fakeController({ entities: {} });
  const device = await makeChill({ controllers: [controller], store: { slot: 1 } });
  assert.equal(device.available, true);
  assert.equal(device.timers.length, 1); // the settle time runs from the bind
  await device.setMode('cool');
  assert.deepEqual(controller.sent.at(-1), ['select', 'Chill 1 handmatige modus', 'koelen']);

  // The replay shows that slot 1 now holds another unit: dropped before the settle time.
  controller.frame(slotEntityId(1, 'peer'), entity('bbbbbbbbbbbb'));
  assert.equal(device.available, 'chill.unpaired');

  // Nothing said about the unit at all: unpaired once the settle time passed.
  const quiet = fakeController({ entities: {} });
  const waiting = await makeChill({ controllers: [quiet], store: { slot: 1 } });
  assert.equal(waiting.available, true);
  waiting.timers.forEach(fn => fn());
  assert.equal(waiting.available, 'chill.unpaired');
});

test('a Chill waits for its controller when that one is not in Homey yet', async () => {
  const controllers = [];
  const device = await makeChill({ controllers });
  assert.equal(device.available, 'chill.no_controller');

  controllers.push(fakeController());
  device.intervals.forEach(fn => fn()); // the bind retry
  assert.equal(device.available, true);
  assert.equal(device.capabilityValues.thermostat_mode, 'heat');
});

test('pairing lists every Chill on every controller in Homey', async () => {
  const driver = Object.create(ChillDriver.prototype);
  const controllers = [];
  driver.homey = {
    __: key => key,
    drivers: { getDriver: () => ({ getDevices: () => controllers }) },
  };
  await assert.rejects(driver.onPairListDevices(), /chill.pair_no_controller/);
  controllers.push(fakeController({ entities: {} }));
  await assert.rejects(driver.onPairListDevices(), /chill.pair_none/);
  controllers.push(fakeController({
    id: 'oq2',
    entities: { ...slotEntities(1), ...slotEntities(2, { peer: 'bbbbbbbbbbbb', label: '' }) },
  }));
  assert.deepEqual(await driver.onPairListDevices(), [
    { name: 'Zolder', data: { id: `oq2:${PEER}`, controller: 'oq2', peer: PEER } },
    { name: 'Chill 2', data: { id: 'oq2:bbbbbbbbbbbb', controller: 'oq2', peer: 'bbbbbbbbbbbb' } },
  ]);
});

test('the Chill flow cards read and steer the device', async () => {
  const listeners = {};
  const card = id => ({ registerRunListener: fn => { listeners[id] = fn; } });
  const driver = Object.create(ChillDriver.prototype);
  driver.homey = { flow: { getConditionCard: card, getActionCard: card } };
  await driver.onInit();

  const fans = [];
  const device = {
    getActivity: () => 'cooling',
    isWaterTankOk: () => false,
    setFan: async fan => { fans.push(fan); },
  };
  assert.equal(await listeners.chill_is_heating({ device }), false);
  assert.equal(await listeners.chill_is_cooling({ device }), true);
  assert.equal(await listeners.chill_water_tank_ok({ device }), false);
  await listeners.chill_set_fan({ device, fan: 'normal' });
  assert.deepEqual(fans, ['normal']);
});

test('the widget finds the chosen Chill and steers it', async () => {
  const calls = [];
  const chill = (id, name) => ({
    getId: () => id,
    getWidgetState: () => ({ name }),
    setMode: async mode => calls.push([id, 'mode', mode]),
    setTarget: async target => calls.push([id, 'target', target]),
  });
  let devices = [];
  const homey = {
    i18n: { getLanguage: () => 'nl' },
    drivers: { getDriver: () => ({ getDevices: () => devices }) },
  };
  assert.deepEqual(await widgetApi.getChill({ homey, query: {} }), { paired: false, language: 'nl' });

  devices = [chill('a', 'Zolder'), chill('b', 'Slaapkamer')];
  assert.deepEqual(await widgetApi.getChill({ homey, query: { device: 'b' } }), { paired: true, language: 'nl', name: 'Slaapkamer' });
  assert.deepEqual(await widgetApi.getChill({ homey, query: { device: '' } }), { paired: true, language: 'nl', name: 'Zolder' });
  // A chosen Chill that is gone never falls back to another unit.
  assert.deepEqual(await widgetApi.getChill({ homey, query: { device: 'x' } }), { paired: false, language: 'nl' });

  await widgetApi.setMode({ homey, body: { device: 'b', mode: 'cool' } });
  await widgetApi.setTarget({ homey, body: { device: null, target: 21 } });
  assert.deepEqual(calls, [['b', 'mode', 'cool'], ['a', 'target', 21]]);
  await assert.rejects(widgetApi.setMode({ homey, body: { device: 'x', mode: 'off' } }), /unknown device/);
});

test('the controller shares its entity updates and its Chills with Chill devices', () => {
  const device = Object.create(OpenQuattDevice.prototype);
  Object.assign(device, {
    _entities: {}, _telemetry: {}, _heatpumps: {}, _binary: {}, _numeric: {},
  });
  device.hasCapability = () => false;
  device.error = () => {};

  const events = [];
  const unsubscribe = device.subscribe(event => events.push(event));
  device._onState({ id: 'text-chill_1_controller-id', name: 'Chill 1 controller-id', state: PEER });
  device._onState({ id: 'switch-chill_1_ingeschakeld', name: 'Chill 1 ingeschakeld', value: true });
  assert.deepEqual(events.map(event => [event.type, event.id]), [
    ['entity', 'text-chill_1_controller-id'],
    ['entity', 'switch-chill_1_ingeschakeld'],
  ]);
  assert.deepEqual(events[1].entity, { name: 'Chill 1 ingeschakeld', state: null, value: true });
  assert.deepEqual(device.getChills(), [{ slot: 1, peer: PEER, label: '' }]);
  assert.deepEqual(device.getEntity('text-chill_1_controller-id').state, PEER);
  assert.equal(device.getEntity('text-chill_9_naam'), null);

  // A failing listener does not stop the others.
  device.subscribe(() => { throw new Error('boom'); });
  device._notify({ type: 'available', available: false });
  assert.deepEqual(events.at(-1), { type: 'available', available: false });

  unsubscribe();
  device._onState({ id: 'text-chill_1_naam', name: 'Chill 1 naam', state: 'Zolder' });
  assert.equal(events.length, 3);
});
