import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { offlineProbe } from '../src/orchestration/isolation.js';

it('B03/B04: separate stand-ins can use their own endpoint but not a host listener, tool or fake login', async () => {
  const root = mkdtempSync('/tmp/sb-negative-');
  const server = createServer(s => { hits++; s.end(); });
  let hits = 0;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing listener');
    for (const file of ['marker','login','tool']) writeFileSync(join(root,file),'#!/bin/sh\nexit 0\n',{mode:0o700});
    for (const role of ['review','plan','replace']) {
      const { binary, args } = offlineProbe(resolve('tests/helpers/online-stand-in.mjs'),
        ['/usr/bin/node','/client',root,String(addr.port),role]);
      expect(args).not.toContain('--share-net');
      const { stdout } = await promisify(execFile)(binary,args,{env:{FAKE_TOKEN:'synthetic'},timeout:4000});
      expect(JSON.parse(stdout)).toEqual({role, denied:true, child:true, response:'fixed:'+role});
    }
    expect(hits).toBe(0);
  } finally { server.close(); rmSync(root,{recursive:true,force:true}); }
}, 15000);
