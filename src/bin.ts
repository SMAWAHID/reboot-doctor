import { main } from './cli.js';

// A reader that stops early (`... | head -1`) closes the pipe under us. Node then throws EPIPE,
// which would replace the real exit code with 1. A closed reader is not an error: keep the exit code.
process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EPIPE') return;
  throw e;
});

process.exitCode = await main(process.argv.slice(2));
