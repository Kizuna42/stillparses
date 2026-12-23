import type { ChildProcess } from 'node:child_process';

/** Programs at work. None of them outlives this one, or it could write to a directory that has just been removed. */
const running = new Set<ChildProcess>();
process.once('exit', stopAll);

export function tracked(child: ChildProcess): ChildProcess {
  running.add(child);
  return child.once('exit', () => running.delete(child));
}

export function stopAll(): void {
  for (const child of running) child.kill('SIGKILL');
}
