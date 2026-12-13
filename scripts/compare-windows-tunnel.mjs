import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseOfficialProfileText } from '../bridge/one-click-engine.mjs';

function readLocal(dir, name) {
  if (!path.isAbsolute(dir) || !fs.lstatSync(dir).isDirectory()) throw Error();
  const file = path.join(dir, name);
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.size > 65536) throw Error();
  return fs.readFileSync(file, 'utf8');
}

// Compare identifiers only. This never changes trust, registration or startup.
export function compareRegisteredId(input, env = process.env) {
  const valid = value => typeof value === 'string' && /^tunnel_[a-zA-Z0-9_-]{6,128}$/.test(value);
  if (!valid(input)) return 'InvalidInput';
  try {
    const runtime = JSON.parse(readLocal(path.join(env.LOCALAPPDATA, 'AgentContinue'), 'official-runtime.json'));
    if (typeof runtime.alias !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,48}$/i.test(runtime.alias)) return 'Unavailable';
    const raw = readLocal(path.join(env.APPDATA, 'tunnel-client'), runtime.alias + '.yaml');
    const id = parseOfficialProfileText(raw)?.control_plane?.tunnel_id;
    if (!valid(id)) return 'Unavailable';
    return id === input ? 'LocalIdMatches' : 'LocalIdDiffers';
  } catch { return 'Unavailable'; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.platform !== 'win32' || process.argv.length !== 2 || !process.stdin.isTTY) {
    console.error('Use an interactive Windows terminal without arguments.');
    process.exitCode = 2;
  } else {
    process.stderr.write('Official Tunnel ID only (hidden; never enter a key): ');
    const terminal = createInterface({ input: process.stdin, terminal: true, historySize: 0 });
    process.exitCode = 2;
    terminal.once('line', line => {
      terminal.close();
      const result = compareRegisteredId(line.trim());
      console.log('\n' + result + ' (local ID only; ownership not verified)');
      process.exitCode = result === 'LocalIdMatches' ? 0 : 1;
    });
    terminal.once('SIGINT', () => terminal.close());
  }
}
