/** Bounded local reliability check. Never signal a browser by PID. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserManager } from '../src/index.js';

const manager = new BrowserManager(2);
const records = [];
const running = (pid: number) => {
  try { process.kill(pid, 0); return true; } // probe only
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
};
try {
  for (let round = 0; round < 5; round++) {
    const started = performance.now();
    const instance = await manager.launch({ headless: true });
    const launchMs = Math.round(performance.now() - started);
    const page = await instance.newPage();
    await page.setContent('<title>Lifecycle</title><p>Local test</p>');
    assert.equal(await page.title(), 'Lifecycle');
    const browser = page.context().browser()!;
    const session = await browser.newBrowserCDPSession();
    const { processInfo } = await session.send('SystemInfo.getProcessInfo');
    await session.detach();
    const pids = processInfo.map(p => p.id).filter(pid => Number.isSafeInteger(pid) && pid > 0);
    assert.ok(pids.length && pids.every(running));
    const { resources, version, source, profilePath } = await instance.sample();
    assert.ok(resources && resources.processCount > 0);
    // One closure originates outside BrowserManager. The next launch must still work.
    if (round === 2) await browser.close();
    else await instance.close();
    const deadline = performance.now() + 10000;
    while ((!manager.idle || pids.some(running) || existsSync(profilePath)) && performance.now() < deadline) await delay(100);
    assert.equal(pids.filter(running).length, 0, 'A sampled process is still present');
    assert.equal(existsSync(profilePath), false);
    assert.ok(manager.idle);
    records.push({ round: round + 1, version, source, launchMs, ...resources,
      sampledPidsRetired: pids.length, controllerRssBytes: process.memoryUsage().rss });
  }
  console.log(JSON.stringify(records, null, 2));
} finally { await manager.close(); }
