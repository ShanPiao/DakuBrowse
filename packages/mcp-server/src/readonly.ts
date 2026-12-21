#!/usr/bin/env node
process.env.MYBROWSER_MCP_ROLE = 'readonly';
await import('./index.js');
