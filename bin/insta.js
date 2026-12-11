#!/usr/bin/env node
'use strict';

// A closed pager (`insta doctor | head`) is not a command failure.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (error) => {
    if (error.code === 'EPIPE') process.exit(0);
  });
}

async function main() {
  // `insta` with no arguments opens the numbered menu instead of dumping help.
  // cli.js pulls in the Instagram client, so it is loaded only for real commands:
  // the menu opens instantly on a phone without paying that cost first.
  if (process.argv.length === 2) {
    const { menu } = require('../src/ui');
    await menu();
    return;
  }

  const { buildProgram } = require('../src/cli');
  const { setJsonMode, setDryRun } = require('../src/util');

  const program = buildProgram();
  program.hook('preAction', (thisCommand, actionCommand) => {
    const flags = actionCommand.optsWithGlobals();
    setJsonMode(Boolean(flags.json));
    setDryRun(Boolean(flags.dryRun));
  });
  await program.parseAsync(process.argv);
}

main().catch((err) => {
  const { formatError } = require('../src/util');
  formatError(err);
  process.exit(1);
});
