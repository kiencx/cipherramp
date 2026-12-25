// In the place of api.telegram.org: writes the text of each message to a file.  node telegram.mjs <port> <file>
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c)).on('end', () => (appendFileSync(process.argv[3], `${JSON.parse(b).text}\n`), res.end('{"ok":true}')));
}).listen(Number(process.argv[2]), '127.0.0.1');
