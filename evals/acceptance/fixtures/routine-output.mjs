// Freeze the child on either side of the actual fd write. The harness kills
// it before the stream can acknowledge the bytes or SQLite can record success.
import { writeFileSync, writeSync } from 'node:fs';

const original = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...args) => {
  if (!String(chunk).includes(process.env.ROUTINE_LINE)) return original(chunk, ...args);
  if (process.env.ROUTINE_OUTPUT !== 'before') writeSync(1, chunk);
  writeFileSync(process.env.ROUTINE_MARKER, 'ready');
  if (process.env.ROUTINE_OUTPUT === 'error') {
    const callback = args.at(-1);
    if (typeof callback !== 'function') throw new Error('Missing terminal callback');
    queueMicrotask(() => callback(new Error('Synthetic write failure')));
    return true;
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
  throw new Error('Harness did not stop the stalled terminal writer');
};
