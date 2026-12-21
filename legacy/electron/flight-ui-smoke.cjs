/* Run via Electron after a Codex example.com Persona run on each manager. */
const { app } = require('electron');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

app.setPath('userData', mkdtempSync(join(tmpdir(), 'mb-timeline-')));
const shell = pathToFileURL(join(__dirname, 'dist/index.html')).href;
const timeout = setTimeout(() => app.exit(2), 120000);

async function inspect(window) {
  const run = expression => window.webContents.executeJavaScript(expression);
  const waitFor = async expression => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(expression)) return;
      await delay(100);
    }
    throw new Error('Timed out waiting for ' + expression);
  };
  const prefs = window.webContents.getLastWebPreferences();
  assert(prefs.sandbox && prefs.contextIsolation && prefs.webSecurity && !prefs.nodeIntegration);
  await run("document.querySelector('#manager').click()");
  await waitFor("!document.querySelector('#manager-panel').hidden");
  const sequence = ['persona_list', 'persona_validate', 'persona_launch', 'browser_navigate',
    'persona_observe', 'persona_act', 'persona_observe', 'persona_stop'];
  for (const target of ['local', 'wsl']) {
    await run(`document.querySelector('#flight-target').value='${target}';
      document.querySelector('#flight-refresh').click()`);
    await waitFor("document.querySelectorAll('#flight-list button').length >= 8");
    const events = await run(`window.browserApi.flightEvents('${target}')`);
    const end = events.findLastIndex(e => e.action === 'persona_stop' && e.status === 200);
    assert(end >= 7);
    const batch = events.slice(end - 7, end + 1);
    assert.deepEqual(batch.map(e => e.action), sequence);
    assert(batch.every(e => e.status >= 200 && e.status < 300));
    assert(batch.slice(2).every(e => e.instanceId === batch[2].instanceId));
    const rows = await run("Array.from(document.querySelectorAll('#flight-list button'), b => b.textContent)");
    const row = event => {
      const index = rows.findIndex(text => text.includes(event.at) && text.includes(event.action));
      assert(index >= 0, 'event not present');
      return `document.querySelectorAll('#flight-list button')[${index}]`;
    };
    const indexes = batch.map(event => rows.findIndex(text => text.includes(event.at) && text.includes(event.action)));
    assert(indexes.slice(1).every((index, i) => index < indexes[i]));
    for (const event of batch) {
      await run(row(event) + '.click()');
      const detail = await run("JSON.parse(document.querySelector('#flight-detail').textContent)");
      assert.equal(detail.id, event.id);
      if (event.screenshotPath) {
        await waitFor("(() => {const i=document.querySelector('#flight-image');return !i.hidden && i.complete && i.naturalWidth > 0 && i.clientWidth > 0})()");
        assert(await run("document.querySelector('#flight-image').clientWidth <= document.querySelector('#flight-section').clientWidth"));
      } else {
        assert(await run("document.querySelector('#flight-image').hidden && !document.querySelector('#flight-image').hasAttribute('src')"));
      }
    }
    assert(batch[3].screenshotPath && batch[5].screenshotPath);
    await run(row(batch[3]) + '.click();' + row(batch[7]) + '.click()');
    await delay(700);
    assert(await run("document.querySelector('#flight-image').hidden"));
    console.log('PASS', target, '8 events in order, details, two decoded PNGs, rapid selection');
  }
}

app.once('browser-window-created', (_, window) => {
  window.webContents.once('did-finish-load', async () => {
    try {
      assert.equal(window.webContents.getURL(), shell);
      await inspect(window);
      clearTimeout(timeout);
      window.close();
    } catch (error) {
      console.error(error.message);
      app.exit(1);
    }
  });
});
require('./dist/main.cjs');
