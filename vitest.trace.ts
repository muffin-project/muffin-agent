// TRACE TEMPORANEO (scratch, non da unire): i test rossi nel log della CI.
import { afterEach } from 'vitest';

afterEach((ctx) => {
  const r = ctx.task.result;
  if (r?.state === 'fail') {
    const errori = (r.errors ?? []).map((e) => String(e.message).slice(0, 400)).join(' | ');
    process.stderr.write(`\nTRACE-FAIL ${ctx.task.file?.name} :: ${ctx.task.name} :: ${errori}\n`);
  }
});
