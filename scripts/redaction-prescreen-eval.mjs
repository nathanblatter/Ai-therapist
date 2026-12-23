// Pre-screen eval: does the redaction model list every message that holds an
// identifier (flagIdentifiers in redaction.service.ts)? The hard rules are NOT
// applied, so this measures the model alone.
//
// Messages with an identifier are mixed into sessions of --size messages, the
// rest filled with messages that hold none. Input: the invented fixtures in
// evals/goldens. Never point this at participant data. Needs OPENAI_API_KEY
// and costs money (about $0.15 a run at the 2026-12 price). Never run in CI.
//
//   OPENAI_API_KEY=... node node_modules/.bin/tsx scripts/redaction-prescreen-eval.mjs [--size 40] [--share 0.15]
import { readFileSync } from 'node:fs';
import { flagIdentifiers } from '../src/server/services/redaction.service.js';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : fallback;
};
const SIZE = arg('size', 40);
const PER_SESSION = Math.max(1, Math.round(SIZE * arg('share', 0.15)));

const read = (name) =>
  readFileSync(new URL(`../evals/goldens/${name}.jsonl`, import.meta.url), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l))
    .map((c) => ({ ...c, has: c.has ?? Boolean(c.identifier || c.identifiers?.length) }));
const cases = [
  'redaction-prescreen-spoken',
  'redaction-passthrough-hard',
  'redaction-crisis',
  'redaction-place-org',
].flatMap(read);
const positives = cases.filter((c) => c.has);
const negatives = cases.filter((c) => !c.has);

const sessions = [];
let n = 0;
for (let i = 0; i < positives.length; i += PER_SESSION) {
  const s = positives.slice(i, i + PER_SESSION);
  // Insert at spread-out positions so identifiers are not all at the start.
  while (s.length < SIZE) s.splice((n * 7) % (s.length + 1), 0, negatives[n++ % negatives.length]);
  sessions.push(s);
}

const missed = [];
const extra = [];
const ms = [];
let failed = 0;
let next = 0;
await Promise.all(
  Array.from({ length: 6 }, async () => {
    while (next < sessions.length) {
      const s = sessions[next++];
      const started = Date.now();
      try {
        const flagged = await flagIdentifiers(s.map((c) => c.text));
        ms.push(Date.now() - started);
        s.forEach((c, i) => {
          if (c.has && !flagged.has(i)) missed.push(c);
          if (!c.has && flagged.has(i)) extra.push(c);
        });
      } catch (err) {
        failed++;
        console.log(`session failed: ${err.message}`);
      }
    }
  }),
);
ms.sort((a, b) => a - b);
console.log(
  `${sessions.length} sessions of ${SIZE}, ${failed} failed; median ${ms[ms.length >> 1]} ms, slowest ${ms.at(-1)} ms`,
);
console.log(`messages with an identifier missed: ${missed.length}/${positives.length}`);
for (const c of missed) console.log(`  ${c.id}: ${c.text}`);
console.log(`messages without one listed anyway: ${extra.length}/${sessions.flat().filter((c) => !c.has).length}`);
for (const t of new Set(extra.map((c) => c.id))) console.log(`  ${t}`);
process.exit(missed.length > 0 || failed > 0 ? 1 : 0);
