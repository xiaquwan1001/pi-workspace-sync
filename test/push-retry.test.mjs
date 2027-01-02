// 只用临时裸仓和两个本地 clone；pre-push 在对端已通告旧 HEAD 后制造真实的更新竞争。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { core } from '../index.mjs';

const branch = 'sync/v1';
const epoch = 'sync/epoch-dev-a.json';

function setEnv(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const prev = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
    t.after(() => { if (prev === undefined) delete process.env[name]; else process.env[name] = prev; });
  }
}

function fixture(t, { empty = false, race = false, reject = false, transient = false, cloneConfig = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pws-push-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 仅夹具造提交时指定身份，不给被测的 pull --rebase 注入开发机身份。
  setEnv(t, {
    GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'global.gitconfig'),
    GIT_CONFIG: undefined, GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined, EMAIL: undefined,
    GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined,
    GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined,
  });
  const git = (dir, ...args) => execFileSync('git', ['-C', path.join(root, dir), ...args], {
    encoding: 'utf8', timeout: 30000, stdio: 'pipe',
  }).trim();
  const commit = (dir, ...args) => git(dir, '-c', `user.name=${dir}`, '-c', `user.email=${dir}@localhost`,
    'commit', '-q', ...args);
  git('.', 'init', '-q', '--bare', '-b', branch, 'remote.git');
  if (!empty) {
    git('.', 'clone', '-q', 'remote.git', 'peer');
    commit('peer', '-m', 'initial', '--allow-empty');
    git('peer', 'push', '-q', 'origin', 'HEAD');
  }
  git('.', 'clone', '-q', ...cloneConfig.flatMap((entry) => ['-c', entry]), 'remote.git', 'device');
  const repo = path.join(root, 'device');
  const cfgCtx = {
    home: root, deviceId: 'dev-a', paths: { dataDir: repo, stateDir: path.join(root, 'state') },
    config: { data: { remote: 'origin', branch }, sync: {} },
  };
  fs.mkdirSync(path.join(repo, 'sync'));
  fs.writeFileSync(path.join(repo, epoch), '{"epoch":1}\n');
  const hook = (file, body) => fs.writeFileSync(path.join(root, file), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
  hook('device/.git/hooks/pre-push', `
    echo push >> .git/pushes
    ${transient ? 'echo "fatal: Connection reset by peer" >&2; exit 1' : ''}
    ${race ? `if [ "$(wc -l < .git/pushes)" -eq 1 ]; then
      unset $(git rev-parse --local-env-vars)
      git -C ../peer -c user.name=peer -c user.email=peer@localhost commit -qm concurrent --allow-empty
      git -C ../peer push -q origin HEAD
    fi` : ''}`);
  if (reject) hook('remote.git/hooks/pre-receive', 'exit 1');
  const pushes = () => {
    const file = path.join(repo, '.git', 'pushes');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').length : 0;
  };
  const head = () => git('device', 'rev-parse', 'HEAD');
  const remote = () => git('remote.git', 'rev-parse', branch);
  const run = (mode) => {
    if (mode === 'sync') return core.syncEngine({ cfgCtx, pushOnly: true, adapters: () => assert.fail('仅推不采集') });
    const result = core.publish.publishData(cfgCtx, 'publish');
    assert.equal(result.then, undefined, 'publishData 必须同步返回');
    return result;
  };
  return { root, repo, cfgCtx, git, commit, hook, run, head, remote, pushes };
}

function diverge(f, peerPath) {
  f.git('device', 'add', '--', epoch);
  f.commit('device', '-m', 'local');
  fs.mkdirSync(path.join(f.root, 'peer', 'sync'));
  fs.writeFileSync(path.join(f.root, 'peer', peerPath), '{"epoch":2}\n');
  f.git('peer', 'add', '--', peerPath);
  f.commit('peer', '-m', 'remote');
  f.git('peer', 'push', '-q', 'origin', 'HEAD');
}

for (const mode of ['sync', 'publish']) {
  for (const staged of [false, true]) {
    const op = staged ? 'fetch' : 'pull';
    test(`${mode}：中文环境下 ${op} 识别空远端，首次推送只发布本设备内容`, async (t) => {
      const f = fixture(t, { empty: true });
      const other = path.join(f.repo, 'other');
      if (staged) {
        fs.writeFileSync(other, 'index');
        f.git('device', 'add', '--', 'other');
        fs.writeFileSync(other, 'worktree');
      }
      // 透明转发给真实 Git；即使机器没有中文翻译，也能验证用于解析 stderr 的子进程环境。
      f.hook('git', `
        case "$3" in
          pull|fetch) echo "$3:$LC_ALL" >> "$2/.git/pull-locales" ;;
        esac
        PATH=\${PATH#*:} exec git "$@"`);
      setEnv(t, { LC_ALL: 'zh_CN.UTF-8', PATH: `${f.root}${path.delimiter}${process.env.PATH}` });
      const res = mode === 'sync' ? await core.syncEngine({ cfgCtx: f.cfgCtx, adapters: [] }) : f.run(mode);
      assert.equal(res.rc, 0, res.pull?.detail ?? res.detail);
      if (mode === 'sync') assert.equal(res.pull.reason, 'remote-ref-missing');
      const locales = fs.readFileSync(path.join(f.repo, '.git', 'pull-locales'), 'utf8').trim().split('\n');
      assert.deepEqual([...new Set(locales)], [`${op}:C`]);
      assert.equal(process.env.LC_ALL, 'zh_CN.UTF-8');
      assert.equal(f.pushes(), 1);
      assert.equal(f.remote(), f.head());
      assert.equal(f.git('remote.git', 'show', `${branch}:${epoch}`), '{"epoch":1}');
      assert.equal(fs.existsSync(path.join(f.cfgCtx.paths.stateDir, 'sync.lock')), false);
      if (staged) {
        assert.equal(f.git('remote.git', 'ls-tree', branch, '--', 'other'), '');
        assert.equal(f.git('device', 'show', ':other'), 'index');
        assert.equal(fs.readFileSync(other, 'utf8'), 'worktree');
      }
    });
  }

  for (const [label, cloneConfig, committer, env] of [
    ['无身份', [], 'pi-workspace-sync <pws@localhost>'],
    ['已配置身份', ['user.name=operator', 'user.email=op@localhost'], 'operator <op@localhost>'],
    ['只配置提交者姓名', ['committer.name=reviewer'], 'reviewer <pws@localhost>'],
    ['环境变量指定身份', [], 'worker <worker@localhost>', {
      GIT_COMMITTER_NAME: 'worker', GIT_COMMITTER_EMAIL: 'worker@localhost',
    }],
  ]) {
    test(`${mode}：${label}时分叉重放保留两端内容和作者，不写入身份配置`, async (t) => {
      const f = fixture(t, { cloneConfig });
      const peerPath = 'sync/epoch-dev-b.json';
      diverge(f, peerPath);
      if (env) Object.assign(process.env, env); // fixture 的 t.after 统一恢复
      const config = () => fs.readFileSync(path.join(f.repo, '.git', 'config'), 'utf8');
      const before = config();
      const res = mode === 'sync' ? await core.syncEngine({ cfgCtx: f.cfgCtx, adapters: [] }) : f.run(mode);
      assert.equal(res.rc, 0, res.pull?.detail ?? res.detail);
      if (mode === 'sync') assert.equal(res.pull.strategy, 'rebase');
      assert.equal(f.pushes(), 1);
      assert.equal(f.remote(), f.head());
      assert.equal(f.git('remote.git', 'show', `${branch}:${epoch}`), '{"epoch":1}');
      assert.equal(f.git('remote.git', 'show', `${branch}:${peerPath}`), '{"epoch":2}');
      const peerCommit = f.git('remote.git', 'log', '-1', '--format=%H', branch, '--', peerPath);
      assert.equal(peerCommit, f.git('peer', 'rev-parse', 'HEAD'));
      assert.equal(f.git('remote.git', 'log', '-1', '--format=%an <%ae>|%cn <%ce>', branch, '--', epoch),
        `device <device@localhost>|${committer}`);
      assert.equal(config(), before);
      assert.equal(fs.existsSync(process.env.GIT_CONFIG_GLOBAL), false);
    });
  }

  test(`${mode}：无身份时重放遇同路径冲突，恢复本地分支且不推送`, async (t) => {
    const f = fixture(t);
    diverge(f, epoch);
    const local = f.head();
    const remote = f.remote();
    const res = await f.run(mode);
    assert.equal(res.rc, mode === 'sync' ? 3 : 1);
    if (mode === 'sync') assert.equal(res.push.stage, 'pull');
    assert.equal(f.pushes(), 0);
    assert.equal(f.head(), local);
    assert.equal(f.remote(), remote);
    assert.equal(f.git('device', 'branch', '--show-current'), branch);
    assert.equal(f.git('device', 'status', '--porcelain'), '');
  });

  test(`${mode}：推送时对端抢先更新，重新拉取后保留两边提交`, async (t) => {
    const f = fixture(t, { race: true });
    const res = await f.run(mode);
    assert.equal(res.rc, 0);
    assert.equal(f.pushes(), 2);
    assert.equal(f.remote(), f.head());
    assert.equal(f.git('device', 'rev-parse', 'HEAD^'), f.git('peer', 'rev-parse', 'HEAD'));
    assert.equal(f.git('remote.git', 'ls-tree', '-r', '--name-only', branch), epoch);
    if (mode === 'publish') assert.deepEqual(res, { rc: 0, detail: '', remotes: ['origin'] });
    else {
      assert.equal(res.pull.skipped, true);
      assert.deepEqual(res.push, { rc: 0, attempts: 2, remote: 'origin', remotes: ['origin'], detail: '' });
    }
  });

  test(`${mode}：重试前远端同设备有新输入，不重放、不做第二次 push`, async (t) => {
    const f = fixture(t);
    f.hook('device/.git/hooks/pre-push', `
      echo push >> .git/pushes
      if [ "$(wc -l < .git/pushes)" -eq 1 ]; then
        unset $(git rev-parse --local-env-vars)
        mkdir -p ../peer/sync
        echo '{"seq":9}' > ../peer/sync/manifest-dev-a.json
        git -C ../peer add -- sync/manifest-dev-a.json
        git -C ../peer -c user.name=peer -c user.email=peer@localhost commit -qm advanced
        git -C ../peer push -q origin HEAD
      fi`);
    const before = f.head();
    const res = await f.run(mode);
    assert.equal(res.rc, mode === 'sync' ? 3 : 1);
    assert.match(res.push?.detail || res.error || res.detail, /人工/);
    assert.equal(f.pushes(), 1);
    assert.equal(f.remote(), f.git('peer', 'rev-parse', 'HEAD'));
    assert.equal(f.git('remote.git', 'ls-tree', '-r', '--name-only', branch), 'sync/manifest-dev-a.json');
    assert.equal(f.git('device', 'rev-parse', 'HEAD^'), before);
    assert.equal(f.git('device', 'ls-tree', '-r', '--name-only', 'HEAD'), epoch);
    assert.notEqual((await f.run(mode)).rc, 0);
    assert.equal(f.pushes(), 1);
  });

  test(`${mode}：服务端 hook 明确拒绝立即失败，不反复推送`, async (t) => {
    const f = fixture(t, { reject: true });
    const before = f.remote();
    const res = await f.run(mode);
    assert.equal(res.rc, mode === 'sync' ? 3 : 1);
    assert.equal(f.pushes(), 1);
    assert.equal(f.remote(), before);
    assert.notEqual(f.head(), before);
    if (mode === 'sync') {
      assert.equal(res.degraded, true);
      assert.equal(res.push.attempts, 1);
      assert.equal(res.push.rc, 1);
      assert.match(res.push.detail, /hook declined/);
    } else {
      assert.deepEqual(res.remotes, ['origin']);
      assert.match(res.detail, /^origin: .*hook declined/s);
    }
  });

  test(`${mode}：模拟瞬断，预算耗尽即返回最后一次错误，不叠加底层重试`, async (t) => {
    const f = fixture(t, { transient: true });
    f.cfgCtx.config.sync.push_retries = 2;
    const before = f.remote();
    const res = await f.run(mode);
    assert.equal(res.rc, mode === 'sync' ? 3 : 1);
    assert.match(res.push?.detail ?? res.detail, /Connection reset/);
    assert.equal(f.pushes(), mode === 'sync' ? 2 : 3);
    if (mode === 'sync') assert.equal(res.push.attempts, 2);
    assert.equal(f.remote(), before);
    assert.notEqual(f.head(), before);
  });

  test(`${mode}：重试拉取遇暂存保护就停，不再推送，保留索引版与工作树版`, async (t) => {
    const f = fixture(t, { race: true });
    const file = path.join(f.repo, 'other');
    fs.writeFileSync(file, 'index');
    f.git('device', 'add', '--', 'other');
    fs.writeFileSync(file, 'worktree');
    const res = await f.run(mode);
    assert.equal(res.rc, mode === 'sync' ? 3 : 1);
    assert.match(res.push?.detail ?? res.detail, /暂存/);
    if (mode === 'sync') {
      assert.equal(res.push.attempts, 2);
      assert.equal(res.push.stage, 'pull');
      assert.notEqual(res.push.rc, 0);
    }
    assert.equal(f.pushes(), 1);
    assert.equal(f.remote(), f.git('peer', 'rev-parse', 'HEAD'));
    assert.equal(f.git('device', 'show', ':other'), 'index');
    assert.equal(fs.readFileSync(file, 'utf8'), 'worktree');
  });

  test(`${mode}：离线时 dry 不提交；发布前拉取失败保留本地提交且不推`, async (t) => {
    const f = fixture(t);
    const before = f.head();
    fs.renameSync(path.join(f.root, 'remote.git'), path.join(f.root, 'offline.git'));
    const dry = mode === 'sync' ? await core.syncEngine({ cfgCtx: f.cfgCtx, dryRun: true, adapters: [] })
      : core.publish.publishData(f.cfgCtx, 'dry', { dry: true });
    assert.equal(dry.rc, 0);
    assert.equal(f.head(), before);
    const res = await f.run(mode);
    assert.equal(res.rc, mode === 'sync' ? 3 : 1);
    if (mode === 'sync') {
      assert.equal(res.push.stage, 'pull');
      assert.equal(res.push.attempts, 1);
      assert.notEqual(res.push.rc, 0);
    } else assert.match(res.detail, /^origin: .+/);
    assert.notEqual(f.head(), before);
    assert.equal(f.pushes(), 0);
  });
}

test('sync：push_retries=0 仍尝试一次，竞争失败不再重试', async (t) => {
  const f = fixture(t, { race: true });
  f.cfgCtx.config.sync.push_retries = 0;
  const res = await f.run('sync');
  assert.equal(res.rc, 3);
  assert.equal(res.push.attempts, 1);
  assert.notEqual(res.push.rc, 0);
  assert.equal(f.pushes(), 1);
  assert.notEqual(f.remote(), f.head());
});
