'use strict';

const Homey = require('homey');
const {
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
} = require('../../lib/chill');

// How often an unbound Chill looks for its controller again (app start, a re-added controller).
const BIND_RETRY_MS = 10000;
// After the controller (re)connects, how long its replay of entities may take before a unit
// that is missing from it counts as unpaired. Replaying well over a thousand entities takes
// the controller some 20 to 40 seconds.
const SETTLE_MS = 60000;
const LAST_MODE_KEY = 'lastMode';
const SLOT_KEY = 'slot';

// Entities that feed a capability one-to-one.
const DIRECT_CAPABILITIES = {
  target: 'target_temperature',
  room: 'measure_temperature',
  humidity: 'measure_humidity',
  waterIn: 'measure_temperature.water_in',
  waterOut: 'measure_temperature.water_out',
  running: 'oq_chill_compressor',
  fault: 'alarm_generic',
};
const STATUS_KEYS = ['link', 'fault', 'blocked', 'command'];
const ACTIVITY_TRIGGERS = {
  heating: 'chill_heating_started',
  cooling: 'chill_cooling_started',
  off: 'chill_stopped',
};

/**
 * One Quatt Chill paired on an OpenQuatt controller. It rides on that
 * controller's connection (drivers/openquatt subscribe) and sends its commands
 * through the controller's client; the unit is found by its controller id, so
 * it follows a move to another slot.
 */
class ChillDevice extends Homey.Device {

  async onInit() {
    this._values = {};
    this._controller = null;
    this._unsubscribe = null;
    this._controllerAvailable = false;
    this._settled = false;
    this._unpaired = false;
    this._slot = this.getStoreValue(SLOT_KEY) || null;
    this._activity = null;
    this._tank = undefined;
    // The last known tank state (never null), so a link drop does not re-fire the trigger.
    this._tankKnown = undefined;

    this.registerCapabilityListener('thermostat_mode', value => this.setMode(value));
    this.registerCapabilityListener('onoff', value => this.setPower(value));
    this.registerCapabilityListener('target_temperature', value => this.setTarget(value));
    this.registerCapabilityListener('oq_chill_fan', value => this.setFan(value));

    this._bind();
    this._bindTimer = this.homey.setInterval(() => {
      if (!this._controller) this._bind();
    }, BIND_RETRY_MS);
  }

  async onUninit() {
    this._teardown();
  }

  async onDeleted() {
    this._teardown();
  }

  /** What the unit was commanded to do: 'heating', 'cooling' or 'off'. */
  getActivity() {
    return this._activity || 'off';
  }

  /** In place and not full; half full still counts as fine. */
  isWaterTankOk() {
    return this._tank === 'ok' || this._tank === 'half';
  }

  async setMode(mode) {
    const option = MODE_TO_OPTION[mode];
    if (!option) throw new Error(this.homey.__('chill.invalid_value'));
    await this._send('select', 'mode', option);
  }

  /** Off is the manual mode "off"; on brings back the last mode (automatic at first). */
  async setPower(on) {
    await this.setMode(on ? this.getStoreValue(LAST_MODE_KEY) || 'auto' : 'off');
  }

  async setTarget(value) {
    const target = Number(value);
    if (!Number.isFinite(target)) throw new Error(this.homey.__('chill.invalid_value'));
    await this._send('number', 'target', target);
  }

  async setFan(fan) {
    const option = FAN_TO_OPTION[fan];
    if (!option) throw new Error(this.homey.__('chill.invalid_value'));
    await this._send('select', 'fan', option);
  }

  /** Everything the Chill widget shows. */
  getWidgetState() {
    const cap = id => (this.hasCapability(id) ? this.getCapabilityValue(id) : null);
    return {
      name: this.getName(),
      available: this.getAvailable(),
      status: chillStatus(this._statusInput()),
      statusText: cap('oq_chill_status'),
      mode: cap('thermostat_mode'),
      target: cap('target_temperature'),
      room: cap('measure_temperature'),
      humidity: cap('measure_humidity'),
      fan: cap('oq_chill_fan'),
      compressor: cap('oq_chill_compressor'),
      tank: this._tank === undefined ? null : this._tank,
    };
  }

  async _send(kind, key, value) {
    const controller = this._controller;
    if (!controller || !controller.client || this._slot === null || this._unpaired) {
      throw new Error(this.homey.__('chill.unavailable'));
    }
    const name = slotEntityName(this._slot, key);
    if (kind === 'select') await controller.client.setSelect(name, value);
    else await controller.client.setNumber(name, value);
  }

  _teardown() {
    if (this._bindTimer) {
      this.homey.clearInterval(this._bindTimer);
      this._bindTimer = null;
    }
    if (this._settleTimer) {
      this.homey.clearTimeout(this._settleTimer);
      this._settleTimer = null;
    }
    this._unbind();
  }

  _findController() {
    const { controller: controllerId } = this.getData();
    try {
      return this.homey.drivers.getDriver('openquatt').getDevices()
        .find(device => device.getData().id === controllerId) || null;
    } catch (err) {
      // The controller driver is not ready yet; the retry timer tries again.
      return null;
    }
  }

  _bind() {
    const controller = this._findController();
    if (!controller) {
      this.setUnavailable(this.homey.__('chill.no_controller')).catch(this.error);
      return;
    }
    this._controller = controller;
    this._controllerAvailable = controller.getAvailable();
    this._unsubscribe = controller.subscribe(event => this._onEvent(event));
    // Its replay may still be running, so give it the same time as after a reconnect.
    this._startSettle();
    this._resync();
  }

  _startSettle() {
    this._settled = false;
    if (this._settleTimer) this.homey.clearTimeout(this._settleTimer);
    this._settleTimer = null;
    if (!this._controllerAvailable) return;
    this._settleTimer = this.homey.setTimeout(() => {
      this._settleTimer = null;
      this._settled = true;
      this._resync();
    }, SETTLE_MS);
  }

  _unbind() {
    if (this._unsubscribe) this._unsubscribe();
    this._unsubscribe = null;
    this._controller = null;
    this._controllerAvailable = false;
  }

  _onEvent(event) {
    if (event.type === 'gone') {
      this._unbind();
      this.setUnavailable(this.homey.__('chill.no_controller')).catch(this.error);
      return;
    }
    if (event.type === 'available') {
      this._controllerAvailable = event.available;
      this._startSettle();
      this._updateAvailability();
      return;
    }
    if (event.type !== 'entity') return;
    const parsed = parseSlotEntityId(event.id);
    if (!parsed) return;
    // These decide which slot (if any) the unit occupies.
    if (parsed.key === 'enabled' || parsed.key === 'peer') {
      this._resync();
      return;
    }
    if (!this._unpaired && parsed.slot === this._slot) this._apply(parsed.key, event.entity);
  }

  // Finds the unit's slot and takes over that slot's current values. A slot that shows it is
  // not this unit's (another or no controller id, or switched off) is dropped at once; while the
  // controller is still replaying and says nothing about it yet, the last slot is kept.
  _resync() {
    const controller = this._controller;
    if (!controller) return;
    const { peer } = this.getData();
    const chill = controller.getChills().find(candidate => candidate.peer === peer);
    if (chill) {
      this._unpaired = false;
      if (chill.slot !== this._slot) {
        this._slot = chill.slot;
        this.setStoreValue(SLOT_KEY, chill.slot).catch(this.error);
      }
      for (const key of Object.keys(SLOT_ENTITIES)) {
        const entity = controller.getEntity(slotEntityId(chill.slot, key));
        if (entity) this._apply(key, entity);
      }
    } else if (this._slot !== null && this._slotTaken(controller, this._slot, peer)) {
      this._slot = null;
      this._unpaired = true;
      this.setStoreValue(SLOT_KEY, null).catch(this.error);
    } else if (this._settled) {
      this._unpaired = true;
    }
    this._updateAvailability();
  }

  // The controller reports the slot as someone else's, empty or switched off.
  _slotTaken(controller, slot, peer) {
    const slotPeer = controller.getEntity(slotEntityId(slot, 'peer'));
    const enabled = controller.getEntity(slotEntityId(slot, 'enabled'));
    const id = slotPeer && typeof slotPeer.state === 'string' ? slotPeer.state.trim() : null;
    return (id !== null && id !== peer) || (enabled !== null && enabled.value === false);
  }

  _updateAvailability() {
    if (!this._controller) return;
    if (!this._controllerAvailable) {
      this.setUnavailable(this.homey.__('chill.controller_unreachable')).catch(this.error);
    } else if (this._unpaired || this._slot === null) {
      this.setUnavailable(this.homey.__('chill.unpaired')).catch(this.error);
    } else {
      this.setAvailable().catch(this.error);
    }
  }

  _apply(key, entity) {
    const value = entity ? entity.value : null;
    this._values[key] = value;

    const direct = DIRECT_CAPABILITIES[key];
    if (direct) this._set(direct, value);

    if (key === 'mode') {
      const mode = OPTION_TO_MODE[value] || null;
      this._set('thermostat_mode', mode);
      this._set('onoff', mode === null ? null : mode !== 'off');
      if (mode && mode !== 'off' && this.getStoreValue(LAST_MODE_KEY) !== mode) {
        this.setStoreValue(LAST_MODE_KEY, mode).catch(this.error);
      }
    } else if (key === 'fan') {
      this._set('oq_chill_fan', OPTION_TO_FAN[value] || null);
    } else if (key === 'tank') {
      this._onTank(tankState(value));
    }

    if (STATUS_KEYS.includes(key)) this._updateStatus();
  }

  _set(capability, value) {
    if (!this.hasCapability(capability) || this.getCapabilityValue(capability) === value) return;
    this.setCapabilityValue(capability, value).catch(this.error);
  }

  _statusInput() {
    const {
      link, fault, blocked, command,
    } = this._values;
    return {
      link, fault, blocked, command,
    };
  }

  _updateStatus() {
    const status = chillStatus(this._statusInput());
    this._set('oq_chill_status', status.key === 'blocked'
      ? this.homey.__('chill.status.blocked', { reason: status.reason })
      : this.homey.__(`chill.status.${status.key}`));

    const { link, command } = this._values;
    if (typeof link === 'string') {
      if (link === 'connected') this.unsetWarning().catch(this.error);
      else this.setWarning(this.homey.__('chill.not_connected')).catch(this.error);
    }

    // The first command is the baseline; only later changes fire the triggers.
    if (typeof command !== 'string') return;
    const next = activity(command);
    const previous = this._activity;
    this._activity = next;
    if (previous === null || previous === next) return;
    this.homey.flow.getDeviceTriggerCard(ACTIVITY_TRIGGERS[next]).trigger(this).catch(this.error);
  }

  _onTank(tank) {
    this._tank = tank;
    this._set('oq_chill_water_tank', tank);
    // Unknown (no link) moves no baseline: the tank did not change while the link was down.
    if (tank === null) return;
    const previous = this._tankKnown;
    this._tankKnown = tank;
    if (previous === undefined || tankNeedsAttention(previous) || !tankNeedsAttention(tank)) return;
    this.homey.flow.getDeviceTriggerCard('chill_water_tank_attention')
      .trigger(this, { state: this.homey.__(`chill.tank.${tank}`) })
      .catch(this.error);
  }

}

module.exports = ChillDevice;
