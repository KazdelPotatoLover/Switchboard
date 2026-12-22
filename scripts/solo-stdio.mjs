// No credentials, project modules, shell, or discovery. The trusted local
// service owns the MCP session and validates the binding on every request.
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';

const [socket, directory] = process.argv.slice(2);
if (!socket || createHash('sha256').update(process.cwd()).digest('hex') !== directory) {
  process.stderr.write('请在已授权的 Git 根目录打开 Codex。\n');
  process.exit(1);
}
const stream = createConnection(socket);
stream.on('error', () => {
  process.stderr.write('本机桥接不可用，请在工作台重新打开目录并检查接入。\n');
  process.exitCode = 1;
});
stream.on('close', () => process.stdin.destroy());
process.stdin.pipe(stream).pipe(process.stdout);
