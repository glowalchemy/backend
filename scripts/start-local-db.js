const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { MongoBinary } = require('mongodb-memory-server-core');

async function main() {
  const dbPath = path.resolve(__dirname, '../.local-mongodb');
  fs.mkdirSync(dbPath, { recursive: true });

  const binPath = await MongoBinary.getPath();
  const port = String(process.env.LOCAL_MONGO_PORT || '27018');

  console.log(`Starting persistent local MongoDB on 127.0.0.1:${port}`);
  console.log(`dbPath: ${dbPath}`);

  const child = spawn(
    binPath,
    ['--dbpath', dbPath, '--port', port, '--bind_ip', '127.0.0.1'],
    { stdio: 'inherit' },
  );

  const shutdown = () => {
    if (!child.killed) {
      child.kill('SIGINT');
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  child.on('exit', (code) => {
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error('Failed to start local MongoDB:', err);
  process.exit(1);
});
