'use strict';

// The Chill chosen in the widget's Devices setting, else the first one paired.
function findChill(homey, id) {
  const devices = homey.drivers.getDriver('chill').getDevices();
  return devices.find(device => device.getId() === id) || (id ? null : devices[0] || null);
}

module.exports = {

  async getChill({ homey, query }) {
    const language = homey.i18n.getLanguage();
    const device = findChill(homey, query.device);
    if (!device) return { paired: false, language };
    return { paired: true, language, ...device.getWidgetState() };
  },

  async setMode({ homey, body }) {
    const { device: id, mode } = body || {};
    const device = findChill(homey, id);
    if (!device) throw new Error('unknown device');
    await device.setMode(mode);
    return {};
  },

  async setTarget({ homey, body }) {
    const { device: id, target } = body || {};
    const device = findChill(homey, id);
    if (!device) throw new Error('unknown device');
    await device.setTarget(target);
    return {};
  },

};
