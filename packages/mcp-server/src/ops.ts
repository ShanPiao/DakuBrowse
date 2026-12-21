#!/usr/bin/env node
process.env.MYBROWSER_MCP_ROLE = 'ops';
await import('./index.js');
