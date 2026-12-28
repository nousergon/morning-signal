/** The program. It makes no episode yet: the steps arrive one by one, and the Python version makes the show. */

if (process.argv.includes('--version')) {
  console.log('morning-signal, the TypeScript version');
} else {
  console.error('morning-signal: the TypeScript version is not finished; nothing was made');
  process.exitCode = 1;
}
