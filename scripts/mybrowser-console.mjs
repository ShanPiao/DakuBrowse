#!/usr/bin/env node
import { resolve } from 'node:path';
import { startGateway } from '../packages/typescript-sdk/dist/gateway.js';

const args = process.argv.slice(2);
const value = (name) => {
  const index = args.indexOf('--' + name);
  return index >= 0 ? args[index + 1] : undefined;
};
const port = Number(value('port') ?? process.env.MYBROWSER_GATEWAY_PORT ?? 4173);
const dist = resolve(value('dist') ?? process.env.MYBROWSER_WEB_CONSOLE_DIST ?? 'packages/web-console/dist');
const gateway = await startGateway({
  port: Number.isInteger(port) ? port : 4173,
  distPath: dist,
  ...(process.env.MYBROWSER_SSH_KNOWN_HOSTS ? { knownHostsPath: process.env.MYBROWSER_SSH_KNOWN_HOSTS } : {})
});
console.log(`DakuBrowse console: ${gateway.url}`);
console.log(`Tunnel API:        ${gateway.url}/gateway/tunnels`);
console.log('Press Ctrl-C to close all SSH tunnels.');
