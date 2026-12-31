import type { Note } from './look.ts';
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
 * "known" the paths of those that became a finding.
 */
export function hiding(older: Model, newer: Model, rejections: { payload: unknown; notes: Note[] }[], known: Set<string>, payloads: Payloads): Hidden[] {
  const found = new Map<string, Hidden>();
  for (const { payload, notes } of rejections) {
    const behind = [...new Set(notes.map(({ path }) => visible(showPath(path))))].filter((path) => known.has(path)).sort();
    if (!behind.length) continue;
    const places = notes.flatMap(({ place }) => (place ? [place] : []));
    for (const { path, place = [] } of notes) {
      const [before, after] = [older, newer].map((model) => [model, ...along(model, place, payload).map(({ inner }) => inner)]) as [(Model | undefined)[], (Model | undefined)[]];
      // The outermost one speaks for those in it.
      const depth = before.findIndex((one, index) => {
        const [two, here] = [after[index], place.slice(0, index)];
        const value = at(payload, here);
        if (!one || !two || !isPlain(value)) return false;
        const [old, now] = [meant(one, value), meant(two, value)];
        if (![old, now].every((model) => model?.kind === 'object' || model?.kind === 'both')) return false;
        const inner = places.filter((each) => here.every((key, step) => each[step] === key)).map((each) => each.slice(index));
        // A rule for the whole object can be around it, and has no say either while a field is wrong.
        const isAround = inner.every((each) => each.length) && [one, two].some(isRuled);
        return (isAround || differs(old!, now!, inner)) && !payloads.meet(one, two, old!, now!);
      });
      if (depth < 0) continue;
      const hidden = { path: visible(showPath(path.slice(0, depth))), behind };
      found.set(JSON.stringify(hidden), hidden);
    }
  }
  return [...found.values()];
}

/** The option of a union that a value is for, or the schema itself if it is something else. */
function meant(model: Model, value: unknown, depth = 0): Model | undefined {
  const inner = unwrap(model);
  if (inner.kind !== 'union' || depth > 20) return inner;
  const [option] = fit(value)(inner.options.map((one) => one()));
  return option && meant(option, value, depth + 1);
}

/** Whether something around what unwrap() gives only runs once that is right: a refinement in Zod 3, or a transform. */
function isRuled(model: Model, depth = 0): boolean {
  return model.kind === 'pipe' || (model.kind === 'wrap' && depth < 20 && (model.functions.length > 0 || isRuled(model.inner(), depth + 1)));
}
