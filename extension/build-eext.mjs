import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const manifestPath = path.join(__dirname, 'extension.json');
const indexPath = path.join(__dirname, 'dist', 'index.js');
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

if (fs.existsSync(eextPath)) fs.unlinkSync(eextPath);

// Build ZIP with strict POSIX forward-slash entry paths ('dist/index.js', 'extension.json')
// PowerShell Compress-Archive uses Windows backslashes ('dist\index.js'), which breaks LCEDA Pro's loader!
const ps = [
  'Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem;',
  `$z = [System.IO.Compression.ZipFile]::Open('${eextPath}', [System.IO.Compression.ZipArchiveMode]::Create);`,
  'try {',
  `  [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($z, '${manifestPath}', 'extension.json', [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null;`,
  `  [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($z, '${indexPath}', 'dist/index.js', [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null;`,
  '} finally { $z.Dispose() }',
  `$r = [System.IO.Compression.ZipFile]::OpenRead('${eextPath}');`,
  'try { $r.Entries | ForEach-Object { Write-Output ($_.FullName + " (" + $_.Length + "B)") } } finally { $r.Dispose() }'
].join(' ');

const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
if (res.status !== 0) {
  throw new Error(`Zip build failed:\n${res.stderr}`);
}

console.log('ZIP entries:\n' + res.stdout.trim());
console.log('Built native LCEDA Pro extension:', eextPath, `(${fs.statSync(eextPath).size} bytes, md5=${md5})`);
