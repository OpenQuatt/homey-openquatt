'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');

const OpenQuattClient = require('../lib/OpenQuattClient');

// Spins up a local HTTP server that mimics the ESPHome web server. The handler
// receives (req, res) and every request is recorded for assertions.
async function withServer(handler, run) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = `127.0.0.1:${server.address().port}`;
  try {
    await run(host, requests);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

function sseHandler(onStream) {
  return (req, res) => {
    if (req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      // Push the headers out now; the client's response callback (and thus the
      // 'connected' event) fires on headers, not on the first data chunk.
      res.flushHeaders();
      onStream(res);
    } else {
      res.writeHead(404);
      res.end();
    }
  };
}

test('_endpoint defaults to port 80 and honours an explicit port', () => {
  assert.deepEqual(new OpenQuattClient('openquatt.local')._endpoint(), {
    host: 'openquatt.local',
    port: 80,
  });
  assert.deepEqual(new OpenQuattClient('192.168.1.10:8080')._endpoint(), {
    host: '192.168.1.10',
    port: 8080,
  });
});

test('emits parsed state events and ignores pings and malformed frames', async () => {
  let stream;
  await withServer(sseHandler(res => { stream = res; }), async host => {
    const client = new OpenQuattClient(host);
    try {
      const states = [];
      client.on('state', state => states.push(state));

      client.connect();
      await once(client, 'connected');

      stream.write('event: ping\r\ndata: \r\n\r\n');
      stream.write('event: state\r\ndata: {"id":"sensor-total_power_input","value":123.4,"state":"123.4 W"}\r\n\r\n');
      stream.write('event: state\r\ndata: not-json\r\n\r\n');
      stream.write('event: state\r\ndata: {"value":1}\r\n\r\n'); // no id -> ignored
      // A frame split across chunks must survive the internal buffering.
      stream.write('event: state\r\ndata: {"id":"switch-manual_cool');
      await new Promise(resolve => setImmediate(resolve));
      stream.write('ing_enable","state":"ON","value":true}\r\n\r\n');

      while (states.length < 2) await once(client, 'state');

      assert.equal(states.length, 2);
      assert.equal(states[0].id, 'sensor-total_power_input');
      assert.equal(states[0].value, 123.4);
      assert.equal(states[1].id, 'switch-manual_cooling_enable');
      assert.equal(states[1].value, true);
    } finally {
      client.close();
    }
  });
});

// ESPHome's web server v3 (shipped by OpenQuatt from v0.48 / ESPHome 2026.8)
// identifies entities by display name instead of object_id. These frames are
// verbatim from a v3 controller; the client must hand the device layer the same
// ids a v2 controller produced, or nothing maps and every value stays empty.
test('normalises web server v3 frame ids to the object_id form', async () => {
  let stream;
  await withServer(sseHandler(res => { stream = res; }), async host => {
    const client = new OpenQuattClient(host);
    try {
      const states = [];
      client.on('state', state => states.push(state));

      client.connect();
      await once(client, 'connected');

      const frames = [
        '{"id":"sensor/Water Supply Temp (Selected)","domain":"sensor","name":"Water Supply Temp (Selected)","value":null,"state":"NA","uom":"\u00b0C"}',
        '{"id":"binary_sensor/HP1 - Defrost","domain":"binary_sensor","name":"HP1 - Defrost","value":false,"state":"OFF"}',
        '{"id":"switch/OpenQuatt Enabled","domain":"switch","name":"OpenQuatt Enabled","value":true,"state":"ON"}',
        '{"id":"text_sensor/Control Mode","domain":"text_sensor","name":"Control Mode","value":"CM98","state":"CM98"}',
        // An en dash is one character, so one underscore, as in ESPHome's own object_id.
        '{"id":"sensor/Power House \u2013 P_req","domain":"sensor","name":"Power House \u2013 P_req","value":1850,"state":"1850 W"}',
      ];
      for (const frame of frames) stream.write(`event: state\r\ndata: ${frame}\r\n\r\n`);

      while (states.length < frames.length) await once(client, 'state');

      assert.deepEqual(states.map(state => state.id), [
        'sensor-water_supply_temp__selected_',
        'binary_sensor-hp1_-_defrost',
        'switch-openquatt_enabled',
        'text_sensor-control_mode',
        'sensor-power_house___p_req',
      ]);
      // The rest of the frame is passed through untouched.
      assert.equal(states[2].value, true);
      assert.equal(states[3].state, 'CM98');
      assert.equal(states[1].name, 'HP1 - Defrost');
    } finally {
      client.close();
    }
  });
});

test('takes the display name from a v3 id when the frame has no name', async () => {
  let stream;
  await withServer(sseHandler(res => { stream = res; }), async host => {
    const client = new OpenQuattClient(host);
    try {
      const states = [];
      client.on('state', state => states.push(state));

      client.connect();
      await once(client, 'connected');

      stream.write('event: state\r\ndata: {"id":"sensor/HP2 - Fan speed","value":670,"state":"670 rpm"}\r\n\r\n');
      stream.write('event: state\r\ndata: {"id":"sensor-total_power_input","value":1,"state":"1 W"}\r\n\r\n');
      while (states.length < 2) await once(client, 'state');

      assert.equal(states[0].id, 'sensor-hp2_-_fan_speed');
      assert.equal(states[0].name, 'HP2 - Fan speed');
      assert.equal(states[1].name, null);
    } finally {
      client.close();
    }
  });
});

test('emits disconnected when the stream ends', async () => {
  let stream;
  await withServer(sseHandler(res => { stream = res; }), async host => {
    const client = new OpenQuattClient(host);
    try {
      client.connect();
      await once(client, 'connected');

      stream.end();
      const [err] = await once(client, 'disconnected');
      assert.match(err.message, /stream ended/);
    } finally {
      client.close();
    }
  });
});

test('commands POST to name-encoded routes with an explicit Content-Length', async () => {
  const handler = (req, res) => {
    res.writeHead(200);
    res.end();
  };
  await withServer(handler, async (host, requests) => {
    const client = new OpenQuattClient(host);
    await client.setSwitch('Manual Cooling Enable', true);
    await client.setSwitch('Aux relay (R2)', false);
    await client.setSelect('Aux Relay Function', 'Heating demand');
    await client.setNumber('api_input_cooling_dew_point', '15.60');
    await client.pressButton('Reset Energy');

    assert.deepEqual(requests.map(r => `${r.method} ${r.url}`), [
      'POST /switch/Manual%20Cooling%20Enable/turn_on',
      'POST /switch/Aux%20relay%20(R2)/turn_off',
      'POST /select/Aux%20Relay%20Function/set?option=Heating%20demand',
      'POST /number/api_input_cooling_dew_point/set?value=15.60',
      'POST /button/Reset%20Energy/press',
    ]);
    // The ESPHome web server answers 411 without this header.
    for (const r of requests) assert.equal(r.headers['content-length'], '0');
  });
});

test('command failures reject with the HTTP status', async () => {
  const handler = (req, res) => {
    res.writeHead(500);
    res.end();
  };
  await withServer(handler, async host => {
    const client = new OpenQuattClient(host);
    await assert.rejects(
      client.setSwitch('Manual Cooling Enable', true),
      /HTTP 500/,
    );
  });
});

test('getEntity returns the parsed entity and rejects on 404', async () => {
  const handler = (req, res) => {
    if (req.url === '/select/Aux%20Relay%20Function') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"id":"select-aux_relay_function","state":"Heating demand"}');
    } else {
      res.writeHead(404);
      res.end();
    }
  };
  await withServer(handler, async host => {
    const client = new OpenQuattClient(host);
    const entity = await client.getEntity('select', 'Aux Relay Function');
    assert.equal(entity.state, 'Heating demand');

    await assert.rejects(client.getEntity('select', 'Nope'), /HTTP 404/);
  });
});

test('sends the controller login as Basic auth on every route', async () => {
  const handler = (req, res) => {
    if (req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
    } else if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"state":"Heating demand"}');
    } else {
      res.writeHead(200);
      res.end();
    }
  };
  await withServer(handler, async (host, requests) => {
    const client = new OpenQuattClient(host, { username: 'admin', password: 's3cret:pw' });
    try {
      client.connect();
      await once(client, 'connected');
      await client.setSwitch('Manual Cooling Enable', true);
      await client.getEntity('select', 'Aux Relay Function');

      const expected = `Basic ${Buffer.from('admin:s3cret:pw').toString('base64')}`;
      assert.equal(requests.length, 3);
      for (const r of requests) assert.equal(r.headers.authorization, expected);
    } finally {
      client.close();
    }
  });
});

test('sends no Authorization header without a login', async () => {
  const handler = (req, res) => {
    res.writeHead(200);
    res.end();
  };
  await withServer(handler, async (host, requests) => {
    const client = new OpenQuattClient(host, { username: '', password: '' });
    await client.setSwitch('Manual Cooling Enable', true);
    assert.equal(requests[0].headers.authorization, undefined);
  });
});

test('a rejected login disconnects with status 401', async () => {
  const handler = (req, res) => {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Login Required"' });
    res.end();
  };
  await withServer(handler, async host => {
    const client = new OpenQuattClient(host, { username: 'admin', password: 'wrong' });
    try {
      client.connect();
      const [err] = await once(client, 'disconnected');
      assert.equal(err.statusCode, 401);
      assert.match(err.message, /HTTP 401/);
    } finally {
      client.close();
    }
  });
});

test('a new login reconnects the stream with it', async () => {
  const streams = [];
  await withServer(sseHandler(res => { streams.push(res); }), async (host, requests) => {
    const client = new OpenQuattClient(host);
    // Reconnect straight away instead of after the regular backoff.
    client._backoff = 10;
    try {
      client.connect();
      await once(client, 'connected');
      assert.equal(requests[0].headers.authorization, undefined);

      client._backoff = 10;
      client.setCredentials({ username: 'admin', password: 'n3w-password' });
      await once(client, 'connected');
      assert.equal(requests[1].headers.authorization, `Basic ${Buffer.from('admin:n3w-password').toString('base64')}`);

      // The same login again changes nothing.
      client.setCredentials({ username: 'admin', password: 'n3w-password' });
      assert.equal(requests.length, 2);
    } finally {
      client.close();
    }
  });
});

// Serves the firmware's bulk endpoint: answers the entities it knows, by the
// key each request line carries, and lists the others as missing.
function bulkHandler(known, bodies) {
  return (req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      bodies.push(body);
      const params = new URLSearchParams(body);
      const entities = {};
      const missing = [];
      for (const line of params.get('entities').split('\n')) {
        const [key, domain, name] = line.split('\t');
        const value = known[`${domain}/${name}`];
        if (value === undefined) missing.push(key);
        else entities[key] = { id: `${domain}/${name}`, value, state: String(value) };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, detail: params.get('detail'), entities, missing, errors: [],
      }));
    });
  };
}

test('getEntities reads internal entities through the bulk endpoint', async () => {
  const bodies = [];
  const known = {
    'sensor/HP1 - Compressor starts 2h': 4,
    'number/Compressor starts 2h warning limit': '6',
  };
  await withServer(bulkHandler(known, bodies), async (host, requests) => {
    const client = new OpenQuattClient(host, { username: 'admin', password: 'pw' });
    const states = await client.getEntities([
      ['sensor', 'HP1 - Compressor starts 2h'],
      ['sensor', 'HP2 - Compressor starts 2h'],
      ['number', 'Compressor starts 2h warning limit'],
    ]);

    assert.deepEqual(states, [
      {
        id: 'sensor-hp1_-_compressor_starts_2h', name: 'HP1 - Compressor starts 2h', value: 4, state: '4',
      },
      {
        id: 'number-compressor_starts_2h_warning_limit', name: 'Compressor starts 2h warning limit', value: '6', state: '6',
      },
    ]);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, '/openquatt/entities');
    assert.equal(requests[0].headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(requests[0].headers.authorization, `Basic ${Buffer.from('admin:pw').toString('base64')}`);
    assert.equal(new URLSearchParams(bodies[0]).get('detail'), 'state');
  });
});

test('getEntities splits long requests into bodies the firmware accepts', async () => {
  const bodies = [];
  const names = Array.from({ length: 30 }, (_, i) => `HP1 - Some rather long entity name number ${i}`);
  const known = Object.fromEntries(names.map((name, i) => [`sensor/${name}`, i]));
  await withServer(bulkHandler(known, bodies), async host => {
    const states = await new OpenQuattClient(host).getEntities(names.map(name => ['sensor', name]));
    assert.equal(states.length, 30);
    assert.ok(bodies.length > 1);
    for (const body of bodies) assert.ok(body.length <= 900, `body of ${body.length} characters`);
  });
});
