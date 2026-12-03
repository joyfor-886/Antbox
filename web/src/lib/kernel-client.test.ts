import test from 'node:test';
import assert from 'node:assert/strict';

import { selectTransport } from './kernel-client';

test('宿主清场走 toolbox.staging.purge@1，不在页面里直连内核', async () => {
  const calls: Array<{ capability: string; input: unknown }> = [];
  (globalThis as { window?: unknown }).window = {
    antmateDesktop: {
      invoke: async (capability: string, input: unknown) => {
        calls.push({ capability, input });
        return { ok: true, data: { purged: { removed: 2, all: true } } };
      },
    },
  };

  try {
    const transport = selectTransport();
    assert.equal(transport.kind, 'antmate-host');
    const result = await transport.purgeStaging();
    assert.deepEqual(calls, [{ capability: 'toolbox.staging.purge@1', input: {} }]);
    assert.deepEqual(result, { ok: true, data: { purged: { removed: 2, all: true } } });
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
});
