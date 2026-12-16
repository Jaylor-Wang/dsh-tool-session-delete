import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

// Exercise the registered slot components without introducing a React dependency.
async function mount({ describe, deletion, refresh = async () => {} } = {}) {
  let exported;
  const slots = new Map();
  const state = [];
  let cursor = 0;
  let effects = [];
  let effectMounted = false;
  const jsx = (type, props) => ({ type, props });
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (next) => { state[index] = next; }];
    },
    useEffect(effect) { if (!effectMounted) effects.push(effect); },
  };
  const primitives = { Button: 'Button', Modal: 'Modal' };
  const source = await fs.readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  const logs = [];
  vm.runInNewContext(source, {
    console: { warn: (...args) => logs.push(args) },
    window: { __ModuleLoader__: { load: ({ factory }) => {
      exported = factory((id) => ({
        react, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
        '@deepseek-ai/dsh-client-ui-primitives': primitives,
      })[id]);
    } } },
  });
  const calls = [];
  let dictionaries;
  exported.apply({
    effect: (fn) => fn(),
    locale: { register: (_ns, values) => { dictionaries = values; } },
    slots: { inject: (_name, fn) => fn(), register: (config, component) => slots.set(config.name, { config, component }) },
    connection: { rpc: { call: async (_path, method) => {
      calls.push(method);
      if (method.endsWith('/describe')) return { ok: true, value: await describe() };
      return { ok: true, value: await deletion() };
    } } },
    get: () => ({ refresh, handleSessionRemoved: (id) => calls.push(`removed:${id}`) }),
  });
  const slot = slots.get('shell.overlay');
  const injected = slot.config.inject();
  let settled = 0;
  const element = slot.component({
    ...injected, useDeleteRequest: () => ({ sessionId: 'session-ui', displayTitle: 'UI session' }),
    t: (key) => dictionaries.en[key] ?? key,
  });
  const props = { ...element.props, onSettle: () => { settled++; } };
  const render = () => {
    cursor = 0;
    const tree = element.type(props);
    for (const effect of effects) effect();
    effects = [];
    effectMounted = true;
    return tree;
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  return { render, tick, calls, logs, state, dictionaries, settled: () => settled };
}

const confirm = (tree) => tree.props.footer.props.children[1].props;
const details = () => ({ live: true, activity: [], sizeBytes: 12 });

test('confirmation stays disabled during loading and after describe failure', async () => {
  let rejectDetails;
  const app = await mount({ describe: () => new Promise((_resolve, reject) => { rejectDetails = reject; }) });
  let button = confirm(app.render());
  assert.equal(button.disabled, true);
  button.onClick();
  assert.equal(app.calls.includes('sessionDelete/deleteSession'), false);
  rejectDetails(new Error('details unavailable'));
  await app.tick();
  button = confirm(app.render());
  assert.equal(button.disabled, true);
  button.onClick();
  assert.equal(app.calls.includes('sessionDelete/deleteSession'), false);
  assert.ok(app.state[1].includes('details unavailable'));
});

test('incomplete delete keeps dialog open and does not retire the row; retry can succeed', async () => {
  let complete = false;
  let refreshes = 0;
  const app = await mount({
    describe: details,
    deletion: () => ({ deleted: complete }),
    refresh: async () => { refreshes++; },
  });
  app.render();
  await app.tick();
  confirm(app.render()).onClick();
  await app.tick();
  assert.equal(app.settled(), 0);
  assert.equal(refreshes, 0);
  assert.equal(app.calls.includes('removed:session-ui'), false);
  assert.ok(app.state[3].includes('incomplete'));
  complete = true;
  confirm(app.render()).onClick();
  await app.tick();
  assert.equal(app.settled(), 1);
  assert.equal(refreshes, 1);
  assert.equal(app.calls.includes('removed:session-ui'), true);
});

test('successful deletion stays successful when sidebar refresh fails', async () => {
  const app = await mount({ describe: details, deletion: () => ({ deleted: true }), refresh: async () => { throw new Error('offline'); } });
  app.render();
  await app.tick();
  confirm(app.render()).onClick();
  await app.tick();
  assert.equal(app.settled(), 1);
  assert.equal(app.calls.includes('removed:session-ui'), true);
  assert.equal(app.logs.length, 1);
  assert.deepEqual(Object.keys(app.dictionaries.zh).sort(), Object.keys(app.dictionaries.en).sort());
});
