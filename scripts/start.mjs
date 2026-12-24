import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

// Under Node this package exports the executable path, not the Electron API.
const electron = createRequire(import.meta.url)('electron');
if (typeof electron !== 'string') throw new Error('缺少 Electron 可执行文件');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, ['.'], { env, stdio: 'inherit' });
child.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
child.on('exit', (code) => { process.exitCode = code ?? 1; });
