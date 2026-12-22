// Synthetic client: fixed local echo only; it has no provider protocol or account.
import assert from 'node:assert/strict';
import console from 'node:console';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
const [root,port,role,child] = process.argv.slice(2);
assert.equal(process.env.FAKE_TOKEN,undefined);
assert.equal(existsSync(root+'/marker'),false);
assert.equal(existsSync(root+'/login'),false);
assert.equal(spawnSync(root+'/tool').error?.code,'ENOENT');
const denied = connect(Number(port),'127.0.0.1');
await assert.rejects(once(denied,'connect'),{code:'ECONNREFUSED'});
if (!child) {
  assert.equal(existsSync('/profile/state'),false);
  writeFileSync('/profile/state',role);
  const proc = spawnSync(process.execPath,process.argv.slice(1).concat('child'),{timeout:2000});
  assert.equal(proc.status,0);
  const endpoint = createServer(s => s.once('data',data => s.end('fixed:'+data)));
  endpoint.listen(0,'127.0.0.1');
  await once(endpoint,'listening');
  const stream = connect(endpoint.address().port,'127.0.0.1');
  stream.write(role);
  const [response] = await once(stream,'data');
  stream.end();
  endpoint.close();
  console.log(JSON.stringify({role, denied:true, child:true, response:response.toString()}));
}
