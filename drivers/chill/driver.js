'use strict';

const Homey = require('homey');

class ChillDriver extends Homey.Driver {

  async onInit() {
    this.homey.flow.getConditionCard('chill_is_heating')
      .registerRunListener(async ({ device }) => device.getActivity() === 'heating');

    this.homey.flow.getConditionCard('chill_is_cooling')
      .registerRunListener(async ({ device }) => device.getActivity() === 'cooling');

    this.homey.flow.getConditionCard('chill_water_tank_ok')
      .registerRunListener(async ({ device }) => device.isWaterTankOk());

    this.homey.flow.getActionCard('chill_set_fan')
      .registerRunListener(async ({ device, fan }) => {
        await device.setFan(fan);
      });
  }

  /**
   * Every Chill paired on an OpenQuatt controller in Homey. A unit is known by
   * its controller and its own controller id, so it keeps its device when it
   * moves to another slot.
   */
  async onPairListDevices() {
    const controllers = this.homey.drivers.getDriver('openquatt').getDevices();
    if (!controllers.length) throw new Error(this.homey.__('chill.pair_no_controller'));

    const chills = controllers.flatMap(controller => {
      const controllerId = controller.getData().id;
      return controller.getChills().map(chill => ({
        name: chill.label || `Chill ${chill.slot}`,
        data: { id: `${controllerId}:${chill.peer}`, controller: controllerId, peer: chill.peer },
      }));
    });
    if (!chills.length) throw new Error(this.homey.__('chill.pair_none'));
    return chills;
  }

}

module.exports = ChillDriver;
