import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localeForCountry, lookupGeoIp } from '../src/geoip.js';
import { PersonaManager } from '../src/persona-manager.js';

test('geoip lookup derives timezone and locale and PersonaManager aligns the record', async () => {
  const previous = process.env.MYBROWSER_ALLOW_PRIVATE_NETWORK;
  process.env.MYBROWSER_ALLOW_PRIVATE_NETWORK = '1';
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ ip: '203.0.113.8', country_code: 'SG', city: 'Singapore', timezone: 'Asia/Singapore' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const directory = await mkdtemp(join(tmpdir(), 'mybrowser-geoip-'));
  try {
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/geo`;
    const geo = await lookupGeoIp({ endpoint });
    assert.equal(geo.country, 'SG');
    assert.equal(geo.timezone, 'Asia/Singapore');
    assert.equal(geo.locale, 'en-SG');
    assert.equal(localeForCountry('JP'), 'ja-JP');

    const personas = new PersonaManager(directory);
    const created = await personas.create({
      label: 'Geo fixture', engineMajor: 159, locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9',
      timezone: 'America/Los_Angeles', egress: { mode: 'proxy', country: 'US', sticky: true, endpoint: 'http://127.0.0.1:1080' }
    });
    const updated = await personas.updateGeo(created.id, {
      timezone: geo.timezone, locale: geo.locale, acceptLanguage: geo.locale, country: geo.country
    });
    assert.equal(updated.locale, 'en-SG');
    assert.equal(updated.timezone, 'Asia/Singapore');
    assert.equal(updated.egress.country, 'SG');
    assert.equal((await personas.validate(created.id)).ok, true);
    personas.close();
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
    if (previous === undefined) delete process.env.MYBROWSER_ALLOW_PRIVATE_NETWORK;
    else process.env.MYBROWSER_ALLOW_PRIVATE_NETWORK = previous;
  }
});
