import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

// Inject an ordinary unlink failure on one synthetic file in the test gateway.
if (process.argv[2] === 'gateway' && process.argv[3] === 'run') {
  const source = join(process.cwd(), 'interrupted-source.txt');
  const unlink = fs.unlinkSync;
  fs.unlinkSync = (path) => {
    if (path === source) {
      throw Object.assign(new Error('fixture unlink failed'), { code: 'EIO' });
    }
    return unlink(path);
  };
  syncBuiltinESMExports();
}
