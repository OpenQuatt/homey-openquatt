'use strict';

/**
 * Quatt Chill units paired with an OpenQuatt controller ("Chill support" in the
 * OpenQuatt firmware). Each unit sits in a numbered slot whose entities are
 * named "Chill <n> …"; this module maps them to keys and back. Ids follow the
 * client's canonical "<domain>-<object_id>" form (see OpenQuattClient).
 *
 * A Chill device in Homey never opens a connection of its own: it rides on the
 * controller's event stream and sends its commands through the controller's
 * client, as the ESP is heap-constrained.
 */

const objectId = name => name.toLowerCase().replace(/[^a-z0-9_-]/g, '_');

// key -> [domain, name after "Chill <n> "]
const SLOT_ENTITIES = {
  enabled: ['switch', 'ingeschakeld'],
  peer: ['text', 'controller-id'],
  label: ['text', 'naam'],
  link: ['text_sensor', 'verbindingsstatus'],
  mode: ['select', 'handmatige modus'],
  target: ['number', 'doeltemperatuur'],
  fan: ['select', 'ventilatorstand'],
  command: ['text_sensor', 'commando'],
  blocked: ['text_sensor', 'blokkade'],
  running: ['binary_sensor', 'draait'],
  fault: ['binary_sensor', 'storing'],
  tank: ['text_sensor', 'waterbak'],
  room: ['sensor', 'ruimte (gemeten)'],
  humidity: ['sensor', 'luchtvochtigheid'],
  waterIn: ['sensor', 'water-in (gemeten)'],
  waterOut: ['sensor', 'water-uit (gemeten)'],
};

const SLOT_ENTITY_ID = /^([a-z_]+)-chill_(\d+)_(.+)$/;
const KEY_BY_ENTITY = Object.fromEntries(Object.entries(SLOT_ENTITIES)
  .map(([key, [domain, suffix]]) => [`${domain}-${objectId(suffix)}`, key]));

/** Display name of a slot entity, as the REST command routes address it. */
function slotEntityName(slot, key) {
  return `Chill ${slot} ${SLOT_ENTITIES[key][1]}`;
}

/** Canonical id of a slot entity, as frames carry it. */
function slotEntityId(slot, key) {
  return `${SLOT_ENTITIES[key][0]}-${objectId(slotEntityName(slot, key))}`;
}

/** { slot, key } for a slot entity id this module knows, else null. */
function parseSlotEntityId(id) {
  const match = SLOT_ENTITY_ID.exec(typeof id === 'string' ? id : '');
  if (!match) return null;
  const key = KEY_BY_ENTITY[`${match[1]}-${match[3]}`];
  return key ? { slot: Number(match[2]), key } : null;
}

const invert = map => Object.fromEntries(Object.entries(map).map(([a, b]) => [b, a]));

// Homey's thermostat_mode -> the firmware's manual mode option (sent verbatim).
const MODE_TO_OPTION = {
  auto: 'auto', heat: 'verwarmen', cool: 'koelen', off: 'uit',
};
const OPTION_TO_MODE = invert(MODE_TO_OPTION);

// Fan picker -> the firmware's fan preset option.
const FAN_TO_OPTION = { low: 'laag', normal: 'normaal', high: 'hoog' };
const OPTION_TO_FAN = invert(FAN_TO_OPTION);

// Condensate water tank states the firmware publishes; "unknown" stays empty.
const TANK_STATES = ['ok', 'half', 'full', 'missing'];
const tankState = value => (TANK_STATES.includes(value) ? value : null);
const tankNeedsAttention = tank => tank === 'full' || tank === 'missing';

/** What the unit was commanded to do: 'heating', 'cooling' or 'off'. */
function activity(command) {
  if (command === 'heat') return 'heating';
  if (command === 'cool') return 'cooling';
  return 'off';
}

/**
 * The status shown on the device, most important first: no connection, a
 * fault, a block (with its firmware reason), else what it was commanded to do.
 * Returns { key, reason } with key one of offline/fault/blocked/heating/cooling/off.
 */
function chillStatus({
  link, fault, blocked, command,
}) {
  if (link !== 'connected') return { key: 'offline' };
  if (fault === true) return { key: 'fault' };
  if (typeof blocked === 'string' && blocked && blocked !== 'geen') return { key: 'blocked', reason: blocked };
  return { key: activity(command) };
}

/**
 * The units paired on a controller, from its entity store ({ id: { value, state } }):
 * every enabled slot with a controller id, in slot order.
 */
function pairedChills(entities) {
  const chills = [];
  for (const [id, entity] of Object.entries(entities || {})) {
    const parsed = parseSlotEntityId(id);
    if (!parsed || parsed.key !== 'enabled' || !entity || entity.value !== true) continue;
    const text = key => {
      const value = (entities[slotEntityId(parsed.slot, key)] || {}).state;
      return typeof value === 'string' ? value.trim() : '';
    };
    const peer = text('peer');
    if (peer) chills.push({ slot: parsed.slot, peer, label: text('label') });
  }
  return chills.sort((a, b) => a.slot - b.slot);
}

module.exports = {
  SLOT_ENTITIES,
  MODE_TO_OPTION,
  OPTION_TO_MODE,
  FAN_TO_OPTION,
  OPTION_TO_FAN,
  slotEntityName,
  slotEntityId,
  parseSlotEntityId,
  tankState,
  tankNeedsAttention,
  activity,
  chillStatus,
  pairedChills,
};
