/**
 * [INPUT]: 依赖 node:fs、src/core/boards.mjs 的 CORE_VERSIONS（桌面 registry 钉住的平台版本）；被 standalone.test.mjs 等需要离线编译的测试使用。
 * [OUTPUT]: 对外提供 fakeIterbPlatform(home, {vendor, arch, board}) → {log, dir, version}：在 $ITERX_HOME/runtime/iterb 预置一个已安装的假 Arduino 平台（版本 = 桌面端钉的 CORE_VERSIONS）；
 *           fakeLibrary(home, {name, header, version})：在 iterb 库目录装一个假库；
 *           fakeIterbSerial(home, {ports, lines}) → {log}：假的 builtin serial-discovery / serial-monitor（真实 pluggable 协议）；FAKE_PORT；
 *           fakeLibraryIndex(home, [{name, version, header}]) → 静态服务器：本机库索引，lib install 离线。
 * [POS]: test/helpers 的 iterb 夹具；iterb 是数据驱动引擎，所以给它一份真实格式的 platform.txt/boards.txt，
 *        配方调用 shell 脚本模拟 gcc/ar/objcopy/上传工具并记日志（检查 #include <...> 与 #include "..."）——走的是 iterb 的真实配方、端口识别与串口路径，离线、无 arduino-cli。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CORE_VERSIONS } from '../../src/core/boards.mjs';

/* 假工具链（Node 脚本，三平台通用）：preproc/compile 按 -I 目录检查 #include <…>，按源文件目录与 -I 目录检查 #include "…"（缺头文件与 gcc 同样报错），
 * ar/link/bin 写出产物，size 报固定尺寸，upload 记一行；所有调用追加到 log（路径写死进脚本，配方子进程不必继承环境） */
const cc = (log) => `import fs from 'node:fs'; import path from 'node:path';
const [op, ...a] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, [op, ...a].join(' ') + '\\n');
function check(src, args) {
  const dirs = args.filter((x) => x.startsWith('-I')).map((x) => x.slice(2));
  const text = fs.readFileSync(src, 'utf8');
  for (const m of text.matchAll(/^\\s*#\\s*include\\s*(<([^>]+)>|"([^"]+)")/gm)) {
    const header = (m[2] ?? m[3]).trim();
    const roots = m[3] !== undefined ? [path.dirname(src), ...dirs] : dirs;
    if (!roots.some((d) => fs.existsSync(path.join(d, header)))) { process.stderr.write(src + ':1:10: fatal error: ' + header + ': No such file or directory\\ncompilation terminated.\\n'); process.exit(1); }
  }
}
const ops = {
  preproc: () => check(a[0], a.slice(1)),
  compile: () => { const [src, obj, ...rest] = a; check(src, rest); fs.mkdirSync(path.dirname(obj), { recursive: true });
    fs.writeFileSync(obj, 'obj ' + src + ' ' + rest.join(' ') + '\\n'); fs.writeFileSync(obj.replace(/\\.o$/, '.d'), obj + ': ' + src + '\\n'); },
  ar: () => fs.appendFileSync(a[0], fs.readFileSync(a[1])),
  link: () => fs.writeFileSync(a[0], Buffer.concat(a.slice(1).map((f) => fs.readFileSync(f)))),
  bin: () => fs.copyFileSync(a[0], a[1]),
  size: () => process.stdout.write('text 1234\\ndata 56\\n'),
  upload: () => process.stdout.write('uploaded ' + a.join(' ') + '\\n'),
};
ops[op]();
`;
const node = process.execPath.replace(/\\/g, '/');

export async function fakeIterbPlatform(home, { vendor = 'arduino', arch = 'avr', board = 'uno' } = {}) {
  // 版本跟随桌面端钉的 core 版本：iterx 编译时按 board.coreVersion 钉平台，版本不符 iterb 会去联网装
  const version = CORE_VERSIONS[`${vendor}:${arch}`] ?? '1.0.0';
  const dir = path.join(home, 'runtime', 'iterb', 'packages', vendor, 'hardware', arch, version);
  await mkdir(path.join(dir, 'cores', 'arduino'), { recursive: true });
  await writeFile(path.join(dir, 'cores', 'arduino', 'Arduino.h'), '#pragma once\n');
  await writeFile(path.join(dir, 'cores', 'arduino', 'main.cpp'), 'int main(){return 0;}\n');
  const log = path.join(home, 'iterb-calls.log');
  await writeFile(path.join(dir, 'cc.mjs'), cc(log));
  await writeFile(path.join(dir, 'boards.txt'), [
    `${board}.name=Fake ${board}`, `${board}.build.core=arduino`, `${board}.build.mcu=fake`, `${board}.build.board=FAKE`,
    `${board}.upload.maximum_size=100000`, `${board}.upload.maximum_data_size=8000`, `${board}.build.boot=qio`, `${board}.build.flash_mode=qio`,
    `${board}.upload.tool.serial=fakeup`, `${board}.vid.0=0x2341`, `${board}.pid.0=0x0043`, '',
  ].join('\n'));
  const run = `"${node}" "{runtime.platform.path}/cc.mjs"`;
  await writeFile(path.join(dir, 'platform.txt'), [
    'name=Fake', `version=${version}`,
    `recipe.preproc.macros=${run} preproc "{source_file}" "-I{build.core.path}" {includes}`,
    `recipe.c.o.pattern=${run} compile "{source_file}" "{object_file}" "-I{build.core.path}" {includes} boot={build.boot} flash_mode={build.flash_mode}`,
    `recipe.cpp.o.pattern=${run} compile "{source_file}" "{object_file}" "-I{build.core.path}" {includes} boot={build.boot} flash_mode={build.flash_mode}`,
    `recipe.S.o.pattern=${run} compile "{source_file}" "{object_file}"`,
    `recipe.ar.pattern=${run} ar "{archive_file_path}" "{object_file}"`,
    `recipe.c.combine.pattern=${run} link "{build.path}/{build.project_name}.elf" {object_files} "{archive_file_path}"`,
    `recipe.objcopy.bin.pattern=${run} bin "{build.path}/{build.project_name}.elf" "{build.path}/{build.project_name}.bin"`,
    `recipe.objcopy.merged.pattern=${run} bin "{build.path}/{build.project_name}.elf" "{build.path}/{build.project_name}.merged.bin"`,
    `recipe.objcopy.hex.pattern=${run} bin "{build.path}/{build.project_name}.elf" "{build.path}/{build.project_name}.hex"`,
    `recipe.size.pattern=${run} size`,
    'recipe.size.regex=^text\\s+([0-9]+)', 'recipe.size.regex.data=^data\\s+([0-9]+)',
    `tools.fakeup.upload.pattern=${run} upload "{serial.port}" "{build.path}/{build.project_name}.hex"`,
    '',
  ].join('\n'));
  await writeFile(path.join(dir, 'iterb.json'), JSON.stringify({ kind: 'platform', entry: { name: 'Fake', architecture: arch, version, toolsDependencies: [] } }));
  return { dir, log, version };
}

/** 在 iterb 库目录（$ITERX_HOME/runtime/iterb/libraries）装一个只有头文件的假库。 */
export async function fakeLibrary(home, { name, header, version = '1.0.0' }) {
  const dir = path.join(home, 'runtime', 'iterb', 'libraries', name.replace(/[^\w.-]+/g, '_'));
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await writeFile(path.join(dir, 'library.properties'), `name=${name}\nversion=${version}\narchitectures=*\n`);
  await writeFile(path.join(dir, 'src', header), '#pragma once\n');
  return dir;
}

/* ------------------------------------------------------------------ *
 *  假的 builtin:serial-discovery / serial-monitor：真实 pluggable 协议（JSON 行），iterb 照常启动它们
 * ------------------------------------------------------------------ */
export const FAKE_PORT = '/dev/cu.usbmodem1101';
export const FAKE_PORTS = [
  { address: FAKE_PORT, label: FAKE_PORT, protocol: 'serial', protocolLabel: 'Serial Port (USB)', properties: { vid: '0x2341', pid: '0x0043', serialNumber: 'X1' } },
  { address: '/dev/cu.Bluetooth-Incoming-Port', label: '/dev/cu.Bluetooth-Incoming-Port', protocol: 'serial', properties: {} },
];

const pluggable = (body) => `#!${process.execPath}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const [cmd, ...args] = line.trim().split(' ');
  if (cmd === 'HELLO') out({ eventType: 'hello', protocolVersion: 1, message: 'OK' });
  else if (cmd === 'QUIT') { out({ eventType: 'quit', message: 'OK' }); process.exit(0); }
  else handle(cmd, args);
});
${body}
`;

/** @param {string} home @param {{ ports?: object[], lines?: string[], log?: string }} [o] → {log} 记录 OPEN/CONFIGURE */
export async function fakeIterbSerial(home, { ports = FAKE_PORTS, lines = ['booting', 'sensor ready t=42'] } = {}) {
  const root = path.join(home, 'runtime', 'iterb', 'packages', 'builtin', 'tools');
  const log = path.join(home, 'serial-calls.log');
  const tools = {
    'serial-discovery': `function handle(cmd) {
  if (cmd === 'START_SYNC') { out({ eventType: 'start_sync', message: 'OK' }); for (const port of ${JSON.stringify(ports)}) out({ eventType: 'add', port }); }
  else if (cmd === 'STOP') out({ eventType: 'stop', message: 'OK' });
}`,
    'serial-monitor': `const fs = require('fs'); let sock = null;
function handle(cmd, args) {
  fs.appendFileSync(${JSON.stringify(log)}, [cmd, ...args].join(' ') + '\\n');
  if (cmd === 'CONFIGURE') out({ eventType: 'configure', message: 'OK' });
  else if (cmd === 'OPEN') {
    const [host, port] = args[0].split(':');
    sock = require('net').connect(Number(port), host, () => {
      out({ eventType: 'open', message: 'OK' });
      ${JSON.stringify(lines)}.forEach((l, i) => setTimeout(() => sock.write(l + '\\n'), 50 + i * 150));
    });
  } else if (cmd === 'CLOSE') { sock?.destroy(); out({ eventType: 'close', message: 'OK' }); }
}`,
  };
  for (const [name, body] of Object.entries(tools)) {
    const dir = path.join(root, name, '1.0.0');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, name), pluggable(body)); await chmod(path.join(dir, name), 0o755);
  }
  return { log };
}

/* ------------------------------------------------------------------ *
 *  假 Arduino 库索引：缓存的 iterb 库索引指向本机静态服务器上的真实 tar.gz（sha256 校验照常），lib install 全离线
 * ------------------------------------------------------------------ */
export async function fakeLibraryIndex(home, libs) {
  const { makeTar, startStaticServer } = await import('./fake-release.mjs');
  const { createHash } = await import('node:crypto');
  const routes = {}; const byName = {};
  for (const { name, version = '1.0.0', header } of libs) {
    const top = `${name.replace(/\W+/g, '_')}-${version}`;
    const tgz = makeTar([{ name: `${top}/library.properties`, data: `name=${name}\nversion=${version}\narchitectures=*\n` }, { name: `${top}/src/${header}`, data: '#pragma once\n' }]);
    const file = `${top}.tar.gz`; routes[`/${file}`] = tgz;
    (byName[name] ??= []).push({ version, fileName: file, checksum: `SHA-256:${createHash('sha256').update(tgz).digest('hex')}`, size: tgz.length, dependencies: [], url: null });
  }
  const srv = await startStaticServer(routes);
  for (const list of Object.values(byName)) for (const e of list) e.url = `${srv.base}/${e.fileName}`;
  const dir = path.join(home, 'runtime', 'iterb', 'indexes');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'libraries.json'), JSON.stringify({ fetchedAt: new Date().toISOString(), byName }));
  return srv;
}
