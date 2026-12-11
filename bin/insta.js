#!/usr/bin/env node
'use strict';

const { buildProgram } = require('../src/cli');
const { setJsonMode, setDryRun } = require('../src/util');

async function main() {
  // `insta` with no arguments opens the numbered menu instead of dumping help.
  if (process.argv.length === 2) {
    const { menu } = require('../src/ui');
    await menu();
    return;
  }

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
