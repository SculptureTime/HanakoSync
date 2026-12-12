import { readFileSync } from 'node:fs';
const lock = JSON.parse(readFileSync(new URL('../release-toolchain.json', import.meta.url), 'utf8'));
const reasons = [];
if (lock.sdk.status !== 'verified' || !lock.sdk.source || !/^[a-f0-9]{64}$/i.test(lock.sdk.sha256 || '') || !lock.sdk.redistributionEvidence) reasons.push('Official SDK source, checksum or redistribution evidence is missing.');
if (lock.packer.status !== 'verified' || !lock.packer.source || !lock.packer.version || !lock.packer.integrityEvidence) reasons.push('Official extension-pack source or integrity evidence is missing.');
// Deliberate release gate: do not permit a metadata-only change to claim a working pipeline.
reasons.push('Independent official packing pipeline and real-host acceptance are not implemented/verified on this branch.');
console.error('RELEASE BLOCKED:\n- ' + reasons.join('\n- '));
console.error('See docs/official-v2-self-check.md. No installation ZIP was generated.');
process.exitCode = 1;
