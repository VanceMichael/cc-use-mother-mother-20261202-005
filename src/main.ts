import { readFileSync } from 'node:fs';
import { configuration } from './config.ts';
import { DeskDatabase } from './storage/database.ts';
import { Identities } from './http/identity.ts';
import { deskServer } from './http/server.ts';
import { seedDemo } from './demo.ts';

function main() {
  const config = configuration(process.argv.slice(2), process.env.PORT);
  const roster = config.demo ? new URL('../../fixtures/actors.json', import.meta.url) : config.roster;
  const identities = new Identities(JSON.parse(readFileSync(roster, 'utf8')), config.demo);
  process.umask(0o077);
  const db = new DeskDatabase(config.database);
  try {
    if (config.demo) {
      seedDemo(db, Date.now());
    }
    const server = deskServer(db, identities);
    server.on('error', (error: NodeJS.ErrnoException) => {
      console.error(`HTTP 监听失败 (${error.code ?? '未知原因'})`);
      db.close();
      process.exitCode = 1;
    });
    server.listen(config.port, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') {
        console.log(`并网办理台 http://127.0.0.1:${address.port} (${config.demo ? '合成演示' : '持久化'})`);
      }
    });
    const shutdown = () => {
      server.close(() => db.close());
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (error) {
    db.close();
    throw error;
  }
}

try {
  main();
} catch (error) {
  const explanation = error instanceof Error ? error.message : '未知原因';
  console.error(`启动失败：${explanation}`);
  process.exitCode = 1;
}
