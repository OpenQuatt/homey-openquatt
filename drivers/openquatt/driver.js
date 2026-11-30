'use strict';

const Homey = require('homey');
const { ID_TO_OPTION } = require('../../lib/auxFunctions');
const { SOURCE_TO_OPTION } = require('../../lib/heatingEnableSources');
const { ROOM_SOURCE_TO_OPTION } = require('../../lib/roomTemperatureSources');
const { dewPoint } = require('../../lib/dewPoint');

// The ESPHome project an OpenQuatt controller announces over mDNS ("openquatt.openquatt", or
// "openquatt.test" for test builds). OpenChill controllers announce "openquatt.openchill" and
// are no controllers: they pair through OpenQuatt and come in as Chill devices.
function isOpenQuattController(result) {
  const project = String(((result && result.txt) || {}).project_name || '');
  return project.startsWith('openquatt.') && !project.startsWith('openquatt.openchill');
}

// Flow dropdown id -> option string as the firmware select expects it.
const SILENT_OVERRIDE_OPTIONS = { schedule: 'Schedule', on: 'On', off: 'Off' };
const CM_OVERRIDE_OPTIONS = {
  auto: 'Auto', cm0: 'Force CM0', cm1: 'Force CM1', cm98: 'Force CM98',
};

class OpenQuattDriver extends Homey.Driver {

  async onInit() {
    // The device passes the previous and current value as state, so each card
    // fires only on the reading that crosses its own threshold.
    this.homey.flow.getDeviceTriggerCard('flow_rose_above')
      .registerRunListener(async ({ threshold }, { previous, current }) => (
        previous <= threshold && current > threshold
      ));

    this.homey.flow.getDeviceTriggerCard('flow_dropped_below')
      .registerRunListener(async ({ threshold }, { previous, current }) => (
        previous >= threshold && current < threshold
      ));

    this.homey.flow.getConditionCard('is_cooling')
      .registerRunListener(async ({ device }) => device.isCooling());

    this.homey.flow.getConditionCard('is_heating')
      .registerRunListener(async ({ device }) => device.isHeating());

    this.homey.flow.getConditionCard('has_fault')
      .registerRunListener(async ({ device }) => device.hasFault());

    this.homey.flow.getConditionCard('is_defrosting')
      .registerRunListener(async ({ device }) => device.isDefrosting());

    this.homey.flow.getConditionCard('boiler_is_active')
      .registerRunListener(async ({ device }) => device.isBoilerActive());

    this.homey.flow.getConditionCard('silent_is_active')
      .registerRunListener(async ({ device }) => device.isSilentActive());

    this.homey.flow.getConditionCard('aux_function_is')
      .registerRunListener(async ({ device, mode }) => (
        device.getCapabilityValue('oq_aux_function') === mode
      ));

    this.homey.flow.getConditionCard('heating_enable_source_is')
      .registerRunListener(async ({ device, source }) => (
        device.getCapabilityValue('oq_heating_enable_source') === source
      ));

    this.homey.flow.getConditionCard('room_temperature_source_is')
      .registerRunListener(async ({ device, source }) => (
        device.getCapabilityValue('oq_room_temperature_source') === source
      ));

    this.homey.flow.getConditionCard('heating_strategy_is')
      .registerRunListener(async ({ device, strategy }) => (
        device.getCapabilityValue('oq_heating_strategy') === strategy
      ));

    this.homey.flow.getConditionCard('dew_point_is_available')
      .registerRunListener(async ({ device }) => device.isDewPointAvailable());

    this.homey.flow.getConditionCard('cooling_is_permitted')
      .registerRunListener(async ({ device }) => device.isCoolingPermitted());

    this.homey.flow.getConditionCard('flow_is_above')
      .registerRunListener(async ({ device, threshold }) => {
        const flow = device.getCapabilityValue('oq_flow');
        return flow !== null && flow > threshold;
      });

    this.homey.flow.getActionCard('set_manual_cooling')
      .registerRunListener(async ({ device, state }) => {
        await device.client.setSwitch('Manual Cooling Enable', state === 'on');
      });

    this.homey.flow.getActionCard('set_aux_function')
      .registerRunListener(async ({ device, mode }) => {
        await device.client.setSelect('Aux Relay Function', ID_TO_OPTION[mode]);
        await device.setCapabilityValue('oq_aux_function', mode).catch(() => {});
      });

    this.homey.flow.getActionCard('set_aux_hysteresis')
      .registerRunListener(async ({ device, hysteresis }) => {
        await device.setAuxHysteresis(hysteresis);
      });

    this.homey.flow.getActionCard('set_aux_relay')
      .registerRunListener(async ({ device, state }) => {
        await device.client.setSwitch('Aux relay (R2)', state === 'on');
      });

    this.homey.flow.getActionCard('set_silent_override')
      .registerRunListener(async ({ device, mode }) => {
        await device.client.setSelect('Silent Mode Override', SILENT_OVERRIDE_OPTIONS[mode]);
      });

    this.homey.flow.getActionCard('force_control_mode')
      .registerRunListener(async ({ device, mode }) => {
        await device.client.setSelect('CM Override', CM_OVERRIDE_OPTIONS[mode]);
      });

    this.homey.flow.getActionCard('set_boiler_assist')
      .registerRunListener(async ({ device, state }) => {
        await device.client.setSwitch('Boiler assist enabled', state === 'on');
      });

    this.homey.flow.getActionCard('set_openquatt_enabled')
      .registerRunListener(async ({ device, state }) => {
        await device.client.setSwitch('OpenQuatt Enabled', state === 'on');
      });

    this.homey.flow.getActionCard('send_dew_point')
      .registerRunListener(async ({ device, dewpoint }) => {
        await device.setDewPoint('flow', dewpoint);
      });

    this.homey.flow.getActionCard('send_outside_temperature')
      .registerRunListener(async ({ device, temperature }) => {
        await device.setInput('outside_temperature', temperature);
      });

    this.homey.flow.getActionCard('send_room_temperature')
      .registerRunListener(async ({ device, temperature }) => {
        await device.setInput('room_temperature', temperature);
      });

    this.homey.flow.getActionCard('send_room_setpoint')
      .registerRunListener(async ({ device, setpoint }) => {
        await device.setInput('room_setpoint', setpoint);
      });

    this.homey.flow.getActionCard('send_heating_supply_target')
      .registerRunListener(async ({ device, target }) => {
        await device.setInput('heating_supply_target', target);
      });

    this.homey.flow.getActionCard('release_heating_supply_target')
      .registerRunListener(async ({ device }) => {
        device.releaseInput('heating_supply_target');
      });

    this.homey.flow.getActionCard('send_heating_curve_offset')
      .registerRunListener(async ({ device, offset }) => {
        await device.setInput('heating_curve_offset', offset);
      });

    this.homey.flow.getActionCard('set_heating_permission')
      .registerRunListener(async ({ device, state }) => {
        await device.setInput('heating_enable', state === 'on');
      });

    this.homey.flow.getActionCard('set_heating_enable_source')
      .registerRunListener(async ({ device, source }) => {
        await device.client.setSelect('Heating Enable Source', SOURCE_TO_OPTION[source]);
        await device.setCapabilityValue('oq_heating_enable_source', source).catch(() => {});
      });

    this.homey.flow.getActionCard('set_room_temperature_source')
      .registerRunListener(async ({ device, source }) => {
        await device.client.setSelect('Room Temperature Source', ROOM_SOURCE_TO_OPTION[source]);
        await device.setCapabilityValue('oq_room_temperature_source', source).catch(() => {});
      });

    this.homey.flow.getActionCard('set_heating_strategy')
      .registerRunListener(async ({ device, strategy }) => {
        await device.setHeatingStrategy(strategy);
      });

    // Thresholds first, so switching it on never runs with the old ones.
    this.homey.flow.getActionCard('set_run_extension')
      .registerRunListener(async ({
        device, state, margin, cooldown,
      }) => {
        await device.client.setNumber('Power House run extension stop margin', margin);
        await device.client.setNumber('Power House run extension restart cooldown', cooldown);
        await device.client.setSwitch('Power House run extension', state === 'on');
      });

    this.homey.flow.getActionCard('set_cooling_permission')
      .registerRunListener(async ({ device, state }) => {
        await device.setInput('cooling_enable', state === 'on');
      });

    this.homey.flow.getActionCard('send_room_dew_point')
      .registerRunListener(async ({
        device, room, temperature, humidity,
      }) => {
        const value = dewPoint(temperature, humidity);
        if (value === null) throw new Error(this.homey.__('dew_point.invalid_input'));
        await device.setDewPoint(`room:${room.trim().toLowerCase()}`, value);
        return { dewpoint: Math.round(value * 100) / 100 };
      });
  }

  async onPairListDevices() {
    const strategy = this.getDiscoveryStrategy();
    const results = Object.values(strategy.getDiscoveryResults()).filter(isOpenQuattController);

    return results.map(result => ({
      name: result.name || 'OpenQuatt',
      data: { id: result.id },
      store: { address: result.address },
    }));
  }

}

module.exports = OpenQuattDriver;
module.exports.isOpenQuattController = isOpenQuattController;
