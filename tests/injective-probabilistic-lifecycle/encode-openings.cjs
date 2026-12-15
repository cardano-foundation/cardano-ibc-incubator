// Run with Gateway's ts-node from cardano/gateway. Pass only base64 block
// strings through JavaScript so the fixture's uint64 fields stay exact.
const { readFileSync } = require('node:fs');
const { encodeBlockOpening } = require('../../cardano/gateway/src/query/services/block-opening');
const bodies = JSON.parse(readFileSync(0, 'utf8'));
const openings = bodies.map((body) => encodeBlockOpening(Buffer.from(body, 'base64')).toString('base64'));
process.stdout.write(JSON.stringify(openings));
