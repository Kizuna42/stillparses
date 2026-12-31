import { readFileSync } from 'node:fs';
const [ours, base] = process.argv.slice(2).map((file) => new Map(readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).flatMap(({ name, found }) => found.map((one) => [[name, one.file, one.schema, one.kind, one.path, one.reason].join('|'), { name, ...one }]))));
const line = (sign, { name, file, schema, kind, path, reason, payload }) => [sign, name, file, schema, kind, path, reason, payload.slice(0, 160)].join(' | ');
const lines = [...[...ours].filter(([key]) => !base.has(key)).map(([, one]) => line('+', one)), ...[...base].filter(([key]) => !ours.has(key)).map(([, one]) => line('-', one))];
console.log(lines.join('\n'));
const text = lines.join('\n').replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
for (let at = 0; at < Math.min(text.length, 24_000); at += 3_000) console.log('::notice title=diff ' + at / 3_000 + '::' + text.slice(at, at + 3_000));
