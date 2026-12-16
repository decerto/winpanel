import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { siteContextKey } from '../src/lib/site-context';

const state = vi.hoisted(() => {
  const first = { id: 'first', zoneId: 'zone', type: 'A', name: 'example.com', content: '192.0.2.1', ttl: 1, proxied: true };
  const selected = { ...first, id: 'selected', content: '192.0.2.2' };
  const secondZone = { ...first, id: 'other', zoneId: 'second', name: 'second.example' };
  const records = [{ ...first }, { ...selected }, { ...secondZone }];
  return {
    records,
    reset() { records.splice(0, records.length, { ...first }, { ...selected }, { ...secondZone }); },
    createRecord: vi.fn(async (fields: Omit<typeof first, 'id'>) => {
      const { zoneId, type, name, content, ttl, proxied } = fields;
      const record = { id: 'created', zoneId, type, name, content, ttl, proxied };
      records.push(record);
      return record;
    }),
    deleteRecord: vi.fn(async ({ recordId }: { recordId: string }) => {
      const index = records.findIndex((record) => record.id === recordId);
      if (index >= 0) records.splice(index, 1);
      return { ok: true };
    }),
    updateRecord: vi.fn(async ({ recordId, changes }: { recordId: string; changes: Partial<typeof first> }) => {
      const record = records.find((row) => row.id === recordId)!;
      Object.assign(record, changes);
      return { ...record };
    }),
  };
});

vi.mock('vue-router', () => ({ useRoute: () => ({ params: { slug: 'example-com' } }) }));
vi.mock('../src/lib/api', () => ({
  api: {
    auth: { me: { query: vi.fn(async () => ({ role: 'user' })) } },
    dns: {
      status: { query: vi.fn(async () => ({ connected: true, source: 'site' })) },
      zones: { query: vi.fn(async () => [{ id: 'zone', name: 'example.com' }, { id: 'second', name: 'second.example' }]) },
      records: { query: vi.fn(async ({ zoneId }: { zoneId: string }) => state.records
        .filter((record) => record.zoneId === zoneId).map((record) => ({ ...record }))) },
      createRecord: { mutate: state.createRecord },
      deleteRecord: { mutate: state.deleteRecord },
      updateRecord: { mutate: state.updateRecord },
    },
  },
  describeError: (error: unknown) => String(error),
}));

const SiteDnsPage = (await import('../src/pages/site/SiteDnsPage.vue')).default;

async function render() {
  const wrapper = mount(SiteDnsPage, {
    global: {
      provide: { [siteContextKey as symbol]: { site: ref({ domains: ['example.com', 'second.example'] }) } },
      stubs: { RouterLink: true, Tooltip: { template: '<span><slot /></span>' } },
    },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  localStorage.clear();
  state.createRecord.mockClear();
  state.deleteRecord.mockClear();
  state.updateRecord.mockClear();
  state.reset();
});

afterEach(() => vi.restoreAllMocks());

describe('website DNS records', () => {
  it('switches the exact Cloudflare record to DNS only and back', async () => {
    const wrapper = await render();
    try {
      const [first, selected] = wrapper.findAll('[role="switch"]');
      expect(selected!.attributes('aria-checked')).toBe('true');
      await selected!.trigger('click');
      await flushPromises();

      expect(state.updateRecord).toHaveBeenLastCalledWith({
        slug: 'example-com', zoneId: 'zone', recordId: 'selected', changes: { proxied: false },
      });
      expect(selected!.attributes('aria-checked')).toBe('false');
      expect(first!.attributes('aria-checked')).toBe('true');

      await selected!.trigger('click');
      await flushPromises();
      expect(state.updateRecord).toHaveBeenLastCalledWith({
        slug: 'example-com', zoneId: 'zone', recordId: 'selected', changes: { proxied: true },
      });
      expect(selected!.attributes('aria-checked')).toBe('true');
    } finally {
      wrapper.unmount();
    }
  });

  it('creates and deletes a record in the selected authorized zone', async () => {
    const wrapper = await render();
    try {
      await wrapper.get('select[aria-label="Cloudflare zone"]').setValue('second');
      await flushPromises();
      expect(wrapper.text()).toContain('Records in second.example');
      expect(wrapper.text()).not.toContain('192.0.2.2');

      await wrapper.findAll('button').find((button) => button.text() === 'Add record')!.trigger('click');
      const form = wrapper.get('form:has(h4)');
      await form.get('select').setValue('TXT');
      const [name, content] = form.findAll('input[type="text"]');
      await name!.setValue('@');
      await content!.setValue('verification=value');
      await form.get('input[type="number"]').setValue(300);
      await form.trigger('submit');
      await flushPromises();

      expect(state.createRecord).toHaveBeenLastCalledWith({
        slug: 'example-com', zoneId: 'second', type: 'TXT', name: 'second.example',
        content: 'verification=value', ttl: 300, proxied: false,
      });
      expect(wrapper.text()).toContain('verification=value');
      expect(wrapper.find('form:has(h4)').exists()).toBe(false);

      vi.spyOn(window, 'confirm').mockReturnValue(true);
      await wrapper.get('button[aria-label="Delete TXT second.example (verification=value)"]').trigger('click');
      await flushPromises();
      expect(state.deleteRecord).toHaveBeenLastCalledWith({ slug: 'example-com', zoneId: 'second', recordId: 'created' });
      expect(wrapper.text()).not.toContain('verification=value');
    } finally {
      wrapper.unmount();
    }
  });

  it('edits only changed fields of the exact selected record', async () => {
    const wrapper = await render();
    try {
      await wrapper.get('button[aria-label="Edit A example.com (192.0.2.2)"]').trigger('click');
      const form = wrapper.get('form:has(h4)');
      await form.findAll('input[type="text"]')[1]!.setValue('192.0.2.50');
      await form.trigger('submit');
      await flushPromises();

      expect(state.updateRecord).toHaveBeenLastCalledWith({
        slug: 'example-com', zoneId: 'zone', recordId: 'selected', changes: { content: '192.0.2.50' },
      });
      expect(wrapper.text()).toContain('192.0.2.50');
      expect(wrapper.text()).toContain('192.0.2.1');
      expect(wrapper.text()).not.toContain('192.0.2.2');
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps the previous record state when Cloudflare rejects a write', async () => {
    state.updateRecord.mockRejectedValueOnce(new Error('Cloudflare refused this write. Check the token permissions.'));
    const wrapper = await render();
    try {
      const toggle = wrapper.get('[role="switch"][aria-label="Cloudflare proxy for A example.com (192.0.2.2)"]');
      await toggle.trigger('click');
      await flushPromises();
      expect(toggle.attributes('aria-checked')).toBe('true');
      expect(toggle.attributes('disabled')).toBeUndefined();
      expect(wrapper.text()).toContain('Cloudflare refused this write. Check the token permissions.');
    } finally {
      wrapper.unmount();
    }
  });
});