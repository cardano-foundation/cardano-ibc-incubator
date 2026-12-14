// Run with Gateway's ts-node from cardano/gateway. Pass only base64 block
// strings through JavaScript so the fixture's uint64 fields stay exact.
const { readFileSync } = require('node:fs');
const { selectBlockOpening } = require('../../cardano/gateway/src/query/services/block-opening');
const bodies = JSON.parse(readFileSync(0, 'utf8'));
const openings = bodies.map((body) => selectBlockOpening(Buffer.from(body, 'base64'))?.toString('base64') ?? null);
process.stdout.write(JSON.stringify(openings));
