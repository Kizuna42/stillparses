import { declares, type Note } from './look.ts';
import type { Model } from './model.ts';
import type { Payloads } from './payloads.ts';
import { differs } from './same.ts';
import { showPath, visible } from './show.ts';
import { along, at, fit, isPlain, unwrap } from './walk.ts';

/** An object that the new version rejects in all old data, so that nobody knows what else differs in it. */
export interface Hidden {
  /** Where it is, as in Finding. */
  path: string;
  /** The paths of the findings that are the only reasons for it. */
  behind: string[];
}

/**
 * Finds the objects of which no old data gets past the rejections. "rejections" has a payload for each set of them, and
 * "reported" the paths of those that became a finding. "shared" are some payloads that both versions accept.
 */
export async function hiding(older: Model, newer: Model, rejections: { payload: unknown; notes: Note[] }[], shared: unknown[], reported: Set<string>, payloads: Payloads): Promise<Hidden[]> {
  const found: Hidden[] = [];
  // One that takes more to accept says nothing new about the same object, so the fewest reasons come first.
  for (const { payload, notes } of [...rejections].sort((a, b) => a.notes.length - b.notes.length)) {
    const behind = [...new Set(notes.map(({ path }) => visible(showPath(path))))].filter((path) => reported.has(path)).sort();
    if (!behind.length) continue;
    const reasons = new Set(behind);
    const places = notes.flatMap(({ place }) => (place ? [place] : []));
    // Many findings can be about the same object.
    const known = new Map<string, boolean>();
    for (const { path, place = [] } of notes) {
      const [before, after] = [older, newer].map((model) => [model, ...along(model, place, payload).map(({ inner }) => inner)]) as [(Model | undefined)[], (Model | undefined)[]];
      // The outermost one speaks for those in it.
      const isHidden = async (one: Model | undefined, index: number): Promise<boolean> => {
        const [two, here] = [after[index], place.slice(0, index)];
        const value = at(payload, here);
        if (!one || !two || !isPlain(value)) return false;
        const [old, now] = [meant(one, value), meant(two, value)];
        if (![old, now].every(({ inner }) => inner?.kind === 'object' || inner?.kind === 'both')) return false;
        const further = places.filter((each) => here.every((key, step) => each[step] === key)).map((each) => each.slice(index));
        // A rule for the whole object can be around it, and has no say either while a field is wrong.
        const isAround = further.every((each) => each.length) && (old.ruled || now.ruled);
        if (!isAround && !differs(old.inner!, now.inner!, further)) return false;
        const isShared = shared.some((each) => {
          const there = at(each, here);
          const model = isPlain(there) && (index ? along(older, here, each).at(-1)!.inner : older);
          return model && meant(model, there).inner === old.inner && declares(old.inner!, there);
        });
        return !isShared && !(await payloads.meet(one, two, old.inner!, now.inner!));
      };
      let depth = 0;
      for (; depth < before.length; depth++) {
        const key = showPath(place.slice(0, depth));
        if (!known.has(key)) known.set(key, await isHidden(before[depth], depth));
        if (known.get(key)) break;
      }
      if (depth === before.length) continue;
      const where = visible(showPath(path.slice(0, depth)));
      if (!found.some((one) => one.path === where && one.behind.every((each) => reasons.has(each)))) found.push({ path: where, behind });
    }
  }
  return found;
}

/** The option of a union that a value is for, or the schema itself if it is something else, and whether there is a rule around that. */
function meant(model: Model, value: unknown, depth = 0): { inner: Model | undefined; ruled: boolean } {
  const inner = unwrap(model);
  const ruled = isRuled(model);
  if (inner.kind !== 'union' || depth > 20) return { inner, ruled };
  const [option] = fit(value)(inner.options.map((one) => one()));
  const chosen = option && meant(option, value, depth + 1);
  return { inner: chosen?.inner, ruled: ruled || inner.functions.length > 0 || !!chosen?.ruled };
}

/** Whether something around what unwrap() gives only runs once that is right: a refinement in Zod 3, or a transform. */
function isRuled(model: Model, depth = 0): boolean {
  return model.kind === 'pipe' || (model.kind === 'wrap' && depth < 20 && (model.functions.length > 0 || isRuled(model.inner(), depth + 1)));
}
