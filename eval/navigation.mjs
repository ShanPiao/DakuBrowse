import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';

export async function navigation({launch, stop, request, directory}) {
  const spec = JSON.parse(await readFile(new URL('./cases/case-001.json', import.meta.url)));
  const metrics = {};
  let released = false;
  let forbidden = 0, dropped = 0, waiting, release;
  const ready = new Promise(resolve => { waiting = resolve; });
  const server = createServer((req, res) => {
    switch (req.url) {
      case '/drop': dropped++; return req.socket.destroy();
      case '/timeout': return;
      case '/hold':
        if (released) return req.socket.destroy();
        release = () => { released = true; req.socket.destroy(); };
        waiting();
        return;
      case '/redirect': return res.writeHead(302, {Location: denied}).end();
      case '/denied': forbidden++; break;
    }
    res.end('<title>ok</title>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const denied = base.replace('127.0.0.1','localhost') + '/denied';
  const post = (id, path, body) => request('/v1/instances/' + id + path, {method:'POST', body});
  const nav = (id,url) => post(id, '/navigate', {url});
  const record = (key, r, extra = true) => {
    const [status, error] = spec.expected[key];
    const actual = r.body?.error ?? null;
    metrics[key] = {status:r.status, error:actual, code:r.body?.code,
      passed: Boolean(extra && r.status === status && actual === error &&
        (status !== 403 || (r.body.rule === 'domain_not_allowed' && r.body.target === denied)) &&
        (status !== 502 || /^ERR_(CONNECTION_(CLOSED|RESET)|EMPTY_RESPONSE)$/.test(r.body.code)))};
  };
  const ids = [];
  try {
    const id = await launch(spec.policy, 'case-001', {timeoutMs:3000});
    ids.push(id);
    record('A', await nav(id, base+'/drop'), dropped > 0);
    record('B', await nav(id, denied));
    record('C', await nav(id, base+'/redirect'), forbidden === 0);
    record('F', await nav(id, base+'/drop'));
    record('D', await nav(id, base+'/timeout'));
    const plain = await launch(undefined, 'case-001-plain');
    ids.push(plain);
    record('E', await nav(plain, base+'/drop'));
    const held = nav(id, base+'/hold');
    await Promise.race([ready, held.then(() => { throw Error('hold did not start'); })]);
    const tab = await post(id, '/tabs', {});
    record('G-block', await nav(id, base+'/redirect'), tab.status < 300);
    release();
    record('G', await held, forbidden === 0);
    const ok = await nav(id, base+'/ok');
    record('H', ok, ok.body?.title === 'ok' && ok.body.status === 200);
    const py = await promisify(execFile)(process.env.EVAL_PYTHON || 'python',
      ['eval/navigation_client.py', id, base+'/drop', denied],
      {encoding:'utf8', timeout:30000, env:{...process.env, MYBROWSER_MANAGER_DIR:directory,
        PYTHONPATH:'packages/python-sdk/src'}});
    const results = JSON.parse(py.stdout);
    record('python-network', results[0]);
    record('python-policy', results[1]);
    return {passed: forbidden === 0 && Object.keys(spec.expected).every(k => metrics[k]?.passed), metrics};
  } finally {
    server.closeAllConnections();
    server.close();
    for (const id of ids) await stop(id);
  }
}
