#!/usr/bin/env node
'use strict';

const { buildProgram } = require('../src/cli');
const { setJsonMode, setDryRun } = require('../src/util');

async function main() {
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
