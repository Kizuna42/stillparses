import { made } from './show.ts';

/** Files of the sizes and types that a rule mentions, and one that is neither large nor unusual. */
export function fileValues(sizes: unknown[], types: unknown[]): File[] {
  const size = sizes.filter((one): one is number => Number.isInteger(one) && (one as number) >= 0);
  const type = types.filter((one): one is string => typeof one === 'string' && /^[a-z]+\/[\w.+-]+$/.test(one));
  return [fileOf(1, 'image/png'), ...type.map((one) => fileOf(1, one)), ...size.map((one) => fileOf(one, type[0] ?? 'image/png')), fileOf(1, 'text/plain'), fileOf(0, 'image/png')];
}

export function fileOf(size: number, type: string): File {
  const name = 'a.' + type.replace(/^.*\/(?:x-|vnd\.)?|\+.*/g, '');
  const text = size > 40 ? '"a".repeat(' + size + ')' : JSON.stringify('a'.repeat(size));
  return made('new File([' + text + '], ' + JSON.stringify(name) + ', { type: ' + JSON.stringify(type) + ' })', () => {
    const file = new File(['a'.repeat(Math.min(size, 40))], name, { type });
    // The size of an upload matters to a schema, but hardly ever what is in it. So nothing has to hold 100 megabytes.
    return size > 40 ? Object.defineProperty(file, 'size', { value: size }) : file;
  });
}
