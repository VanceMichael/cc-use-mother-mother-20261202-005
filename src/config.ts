import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, normalize } from 'node:path';
import { parseArgs } from 'node:util';
import { ensure } from './contracts.ts';

function privateFile(path: string, label: string, missingAllowed: boolean) {
  ensure(isAbsolute(path) && path === normalize(path), 400, 'ABSOLUTE_PATH_REQUIRED',
    `${label}必须使用规范的绝对路径`);
  const parent = dirname(path);
  const parentInfo = statSync(parent);
  ensure(realpathSync(parent) === parent && parentInfo.isDirectory() && (parentInfo.mode & 0o022) === 0,
    400, 'INVALID_PARENT_DIRECTORY', `${label}的父目录须为已存在且仅所有者可写的实际目录`);
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if (missingAllowed && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return path;
    }
    throw error;
  }
  ensure(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && (info.mode & 0o077) === 0,
    400, 'PRIVATE_REGULAR_FILE_REQUIRED', `${label}须为普通文件，且只允许文件所有者访问`);
  return path;
}

export function configuration(args: string[], portFromEnv?: string) {
  const { values } = parseArgs({
    args, strict: true,
    options: {
      mode: { type: 'string', default: 'demo' },
      port: { type: 'string' },
      db: { type: 'string' },
      actors: { type: 'string' },
    },
  });
  const portValue = values.port ?? portFromEnv ?? '8080';
  ensure(/^\d{1,5}$/.test(portValue) && Number(portValue) <= 65535, 400, 'INVALID_PORT',
    '端口需为 0 至 65535 的整数');
  const port = Number(portValue);
  if (values.mode === 'demo') {
    ensure(values.db === undefined && values.actors === undefined, 400, 'DEMO_FILES_FORBIDDEN',
      '演示模式使用内存数据库和合成人员名册');
    return { demo: true as const, port, database: ':memory:' };
  }
  ensure(values.mode === 'live' && values.db && values.actors, 400, 'LIVE_CONFIGURATION_REQUIRED',
    '持久化模式需要 --mode=live、--db 和 --actors');
  const database = privateFile(values.db, '数据库', true);
  const roster = privateFile(values.actors, '人员名册', false);
  ensure(roster !== database && roster !== database + '-wal' && roster !== database + '-shm'
    && roster !== database + '-journal', 400, 'PATHS_OVERLAP', '数据库文件和人员名册需要独立路径');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    privateFile(database + suffix, '数据库附属文件', true);
  }
  return { demo: false as const, port, database, roster };
}
