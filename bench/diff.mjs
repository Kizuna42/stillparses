import { readFileSync } from 'node:fs';
const read = (file) => new Map(readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).map((one) => [one.name, one]));
const [branch, main] = process.argv.slice(2).map(read);
const keyOf = (one) => [one.kind, one.file, one.schema, one.path, one.reason].join('|');
for (const [name, { to, every }] of branch) {
  const before = main.get(name)?.every ?? [];
  const [ours, theirs] = [every, before].map((some) => new Set(some.map(keyOf)));
  const [fresh, gone] = [every.filter((one) => !theirs.has(keyOf(one))), before.filter((one) => !ours.has(keyOf(one)))];
  console.log('## ' + name + ' ' + to + ': ' + every.length + ' findings, ' + before.length + ' on main, ' + fresh.length + ' new, ' + gone.length + ' gone');
  for (const one of fresh) console.log('NEW ' + JSON.stringify(one));
  for (const one of gone) console.log('GONE ' + JSON.stringify(one));
}
