/** One value from each generator, then the next from each. With a limit it stops early, and the generators can go on. */
export function* takeTurns<T>(generators: Iterator<T>[], rounds = Infinity): Generator<T> {
  let running = [...generators];
  for (let round = 0; running.length && round < rounds; round++) {
    const next: typeof running = [];
    for (const generator of running) {
      const { value, done } = generator.next();
      if (done) continue;
      next.push(generator);
      yield value;
    }
    running = next;
  }
}
