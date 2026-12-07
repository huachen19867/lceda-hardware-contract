import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const manifestPath = path.join(__dirname, 'extension.json');
const indexPath = path.join(__dirname, 'dist', 'index.js');
const zipPath = path.join(__dirname, 'lceda-hardware-contract.zip');
const eextPath = path.join(__dirname, 'lceda-hardware-contract.eext');

// Verify syntax of dist/index.js
const chk = spawnSync(process.execPath, ['--check', indexPath], { encoding: 'utf8' });
if (chk.status !== 0) {
  throw new Error(`Syntax error in dist/index.js:\n${chk.stderr}`);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const md5 = crypto.createHash('md5').update(fs.readFileSync(indexPath)).digest('hex');
manifest.files = {
  '/dist/index.js': md5
};
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
if (fs.existsSync(eextPath)) fs.unlinkSync(eextPath);

const ps = `Compress-Archive -Path '${manifestPath}','${path.join(__dirname, 'dist')}' -DestinationPath '${zipPath}' -Force`;
const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
if (res.status !== 0) {
  throw new Error(`Compress-Archive failed:\n${res.stderr}`);
}

fs.renameSync(zipPath, eextPath);
console.log('Built native LCEDA Pro extension:', eextPath, `(${fs.statSync(eextPath).size} bytes, md5=${md5})`);
