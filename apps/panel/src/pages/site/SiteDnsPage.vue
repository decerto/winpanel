<script setup lang="ts">
import { computed, inject, onUnmounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { Cloud, CloudCog, CloudOff, ExternalLink, Globe2, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-vue-next';
import { CLOUDFLARE_TOKEN_PERMISSION_ROWS, DnsRecordType, roleAtLeast, validateDnsRecord, type UserRole } from '@winpanel/shared';
import { api, describeError } from '../../lib/api';
import { siteContextKey } from '../../lib/site-context';
import AlertMessage from '../../components/AlertMessage.vue';
import EmptyState from '../../components/EmptyState.vue';
import HowTo from '../../components/HowTo.vue';
import LoadingBlock from '../../components/LoadingBlock.vue';
import Tooltip from '../../components/Tooltip.vue';

/**
 * DNS for this website, through Cloudflare.
 *
 * The token lives here rather than in server settings because a token only
 * reaches the zones of the Cloudflare account that issued it, and one server
 * routinely hosts domains belonging to different people. Main websites paste
 * their own token; subdomains use the validated token of their parent.
 *
 * The common case is not "edit a record" but "make this domain reach this
 * server", so that is offered as one action. The record table is underneath
 * for when the answer is more complicated than that.
 *
 * The server's address is offered rather than assumed: behind NAT, a load
 * balancer, or a provider's floating IP, the address this machine sees on its
 * own adapter is not the one the world reaches it on. It is prefilled and
 * editable, which is the difference between checking a value and typing one.
 */

const { site } = inject(siteContextKey)!;
const route = useRoute();

const IP_STORAGE_KEY = 'winpanel.serverIpv4';

type Zone = Awaited<ReturnType<typeof api.dns.zones.query>>[number];
type ZoneRecord = Awaited<ReturnType<typeof api.dns.records.query>>[number];
type Connection = Awaited<ReturnType<typeof api.dns.status.query>>;
type Plan = Awaited<ReturnType<typeof api.dns.previewPointDomain.query>>;
type RecordInput = Parameters<typeof api.dns.createRecord.mutate>[0];
type RecordScope = Pick<RecordInput, 'slug' | 'zoneId'>;
type RecordFields = Omit<RecordInput, keyof RecordScope>;

const slug = computed(() => route.params['slug'] as string);

const connection = ref<Connection | null>(null);
const zones = ref<Zone[]>([]);
const records = ref<ZoneRecord[] | null>(null);

const loading = ref(true);
const busy = ref(false);
const recordBusy = ref(false);
const recordsLoading = ref(false);
const recordError = ref<string | null>(null);
const selectedZoneId = ref('');
const editingRecord = ref<ZoneRecord | null>(null);
const draft = ref<RecordFields | null>(null);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);

const token = ref('');
const tokenBusy = ref(false);
const role = ref<UserRole | null>(null);
const isAdmin = computed(() => role.value !== null && roleAtLeast(role.value, 'admin'));

const serverIpv4 = ref(localStorage.getItem(IP_STORAGE_KEY) ?? '');
let loadedServerIpv4 = false;
const proxied = ref(false);
const repointStale = ref(true);

const plan = ref<Plan | null>(null);
const planning = ref(false);
const planError = ref<string | null>(null);

const primaryDomain = computed(() => site.value?.domains[0] ?? '');
const isSubdomain = computed(() => site.value?.isSubdomain === true);
const parentSlug = computed(() => site.value?.parentSlug ?? null);

/** The Cloudflare zone this site's domain belongs to, if the account has it. */
const zone = computed(() => {
  const domain = primaryDomain.value.toLowerCase();
  if (!domain) return null;
  return zones.value
    .filter((entry) => domain === entry.name || domain.endsWith(`.${entry.name}`))
    .sort((left, right) => right.name.length - left.name.length)[0] ?? null;
});
const recordZone = computed(() =>
  zones.value.find((entry) => entry.id === selectedZoneId.value) ?? zone.value ?? zones.value[0] ?? null,
);
const recordBaseName = computed(() => {
  const zoneName = recordZone.value?.name ?? '';
  return site.value?.domains.find((domain) => domain === zoneName || domain.endsWith(`.${zoneName}`)) ?? zoneName;
});

const looksLikeIpv4 = computed(() =>
  /^(\d{1,3}\.){3}\d{1,3}$/.test(serverIpv4.value.trim()),
);

/** Only the edits, so "nothing to do" reads as nothing rather than a list. */
const pending = computed(
  () => plan.value?.changes.filter((change) => change.action !== 'unchanged') ?? [],
);

const removals = computed(() => pending.value.filter((change) => change.action === 'delete'));

async function loadRecords(): Promise<void> {
  const zoneId = recordZone.value?.id;
  const siteSlug = slug.value;
  if (!zoneId) {
    records.value = null;
    return;
  }
  recordsLoading.value = true;
  recordError.value = null;
  try {
    const result = await api.dns.records.query({ slug: siteSlug, zoneId });
    if (slug.value === siteSlug && recordZone.value?.id === zoneId) records.value = result;
  } catch (err) {
    recordError.value = describeError(err);
  } finally {
    recordsLoading.value = false;
  }
}

async function selectRecordZone(zoneId: string): Promise<void> {
  selectedZoneId.value = zoneId;
  records.value = null;
  await loadRecords();
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;

  try {
    const me = await api.auth.me.query().catch(() => null);
    role.value = me?.role ?? null;
    connection.value = await api.dns.status.query({ slug: slug.value });

    if (!loadedServerIpv4 && isAdmin.value) {
      const info = await api.system.info.query().catch(() => null);
      if (info?.suggestedIpv4 && (!serverIpv4.value || info.preferredIpv4 === info.suggestedIpv4)) {
        serverIpv4.value = info.suggestedIpv4;
      }
      loadedServerIpv4 = info !== null;
    }

    if (!connection.value.connected) return;

    zones.value = await api.dns.zones.query({ slug: slug.value });
    await loadRecords();
    await refreshPlan();
  } catch (err) {
    error.value = describeError(err);
  } finally {
    loading.value = false;
  }
}

/**
 * Works out what pointing the domain here would change, before it changes it.
 *
 * A domain arriving from another host brings records that have to be deleted
 * rather than edited — a stray AAAA, a second A record, a CNAME where an A
 * belongs. Showing that list first is the difference between an informed click
 * and a surprise.
 */
async function refreshPlan(): Promise<void> {
  if (!zone.value || !looksLikeIpv4.value) {
    plan.value = null;
    return;
  }

  planning.value = true;
  planError.value = null;

  try {
    plan.value = await api.dns.previewPointDomain.query({
      slug: slug.value,
      domain: primaryDomain.value,
      serverIpv4: serverIpv4.value.trim(),
      proxied: proxied.value,
      repointStale: repointStale.value,
    });
  } catch (err) {
    plan.value = null;
    planError.value = describeError(err);
  } finally {
    planning.value = false;
  }
}

async function connectToken(): Promise<void> {
  tokenBusy.value = true;
  error.value = null;
  notice.value = null;

  try {
    const result = await api.dns.connect.mutate({ slug: slug.value, token: token.value.trim() });
    token.value = '';
    notice.value = result.warning ? `${result.message} ${result.warning}` : result.message;
    await load();
  } catch (err) {
    error.value = describeError(err);
  } finally {
    tokenBusy.value = false;
  }
}

async function forgetToken(): Promise<void> {
  if (
    !window.confirm(
      'Remove this website\u2019s own Cloudflare token?\n\n' +
        'Its DNS records are untouched. You can add a new token for this website afterwards.',
    )
  ) {
    return;
  }

  tokenBusy.value = true;
  error.value = null;
  notice.value = null;

  try {
    await api.dns.disconnect.mutate({ slug: slug.value });
    notice.value = 'The panel has forgotten that token. No DNS records were changed.';
    await load();
  } catch (err) {
    error.value = describeError(err);
  } finally {
    tokenBusy.value = false;
  }
}

async function pointHere(): Promise<void> {
  if (busy.value || recordBusy.value || draft.value) return;
  /*
   * Deletions are the only irreversible part, and they are also the part
   * nobody expects, so they are the only part worth interrupting for.
   */
  if (removals.value.length > 0) {
    const list = removals.value
      .map((change) => `\u2022 ${change.record.type} ${change.record.name} (${change.was})`)
      .join('\n');

    if (
      !window.confirm(
        `${removals.value.length} existing DNS record${removals.value.length === 1 ? '' : 's'} ` +
          'will be deleted, because they send visitors somewhere other than this server:\n\n' +
          `${list}\n\nContinue?`,
      )
    ) {
      return;
    }
  }

  busy.value = true;
  error.value = null;
  notice.value = null;

  try {
    const result = await api.dns.pointDomainHere.mutate({
      slug: slug.value,
      domain: primaryDomain.value,
      serverIpv4: serverIpv4.value.trim(),
      proxied: proxied.value,
      repointStale: repointStale.value,
    });
    localStorage.setItem(IP_STORAGE_KEY, serverIpv4.value.trim());
    notice.value = result.applied.length
      ? `${result.applied.join(', ')}. ${result.note}`
      : result.note;
    await load();
  } catch (err) {
    error.value = describeError(err);
  } finally {
    busy.value = false;
  }
}

function proxyableType(type: ZoneRecord['type']): boolean {
  return type === 'A' || type === 'AAAA' || type === 'CNAME';
}

function canToggleProxy(record: ZoneRecord): boolean {
  return record.proxied || (
    proxyableType(record.type) && record.proxiable !== false &&
    validateDnsRecord({ ...record, proxied: true }).ok
  );
}

async function writeRecord(
  write: (scope: RecordScope) => Promise<{ record?: ZoneRecord; removedId?: string; message: string }>,
  closeEditor = false,
): Promise<void> {
  const zoneId = recordZone.value?.id;
  if (!zoneId || recordBusy.value || recordsLoading.value || busy.value) return;
  const siteSlug = slug.value;
  recordBusy.value = true;
  recordError.value = null;
  notice.value = null;

  try {
    const result = await write({ slug: siteSlug, zoneId });
    if (slug.value !== siteSlug || recordZone.value?.id !== zoneId) return;
    const updated = result.record;
    if (updated) {
      const current = records.value ?? [];
      records.value = current.some((row) => row.id === updated.id)
        ? current.map((row) => row.id === updated.id ? { ...row, ...updated } : row)
        : [...current, updated];
    }
    if (result.removedId) records.value = records.value?.filter((row) => row.id !== result.removedId) ?? null;
    if (closeEditor) closeRecordEditor();
    notice.value = result.message;
    if (zone.value?.id === zoneId) void refreshPlan();
  } catch (err) {
    recordError.value = describeError(err);
  } finally {
    recordBusy.value = false;
  }
}

async function toggleRecordProxy(record: ZoneRecord): Promise<void> {
  const recordId = record.id;
  if (!recordId || !canToggleProxy(record)) return;
  await writeRecord(async (scope) => {
    const updated = await api.dns.updateRecord.mutate({
      ...scope, recordId, changes: { proxied: !record.proxied },
    });
    return { record: updated, message: updated.proxied ? 'Record is now proxied.' : 'Record is now DNS only.' };
  });
}

function openRecordEditor(record?: ZoneRecord): void {
  recordError.value = null;
  editingRecord.value = record ?? null;
  draft.value = {
    type: record?.type ?? 'A',
    name: record?.name ?? recordBaseName.value,
    content: record?.content ?? '',
    ttl: record?.ttl ?? 1,
    priority: record?.priority ?? 10,
    proxied: record?.proxied ?? false,
  };
}

function closeRecordEditor(): void {
  draft.value = null;
  editingRecord.value = null;
  recordError.value = null;
}

async function saveRecord(): Promise<void> {
  if (!draft.value) return;
  const input = draft.value;
  const name = input.name.trim().toLowerCase();
  const qualifiedName = name === '@' ? recordBaseName.value
    : name.includes('.') ? name.replace(/\.$/, '') : `${name}.${recordBaseName.value}`;
  const proxy = input.proxied && proxyableType(input.type);
  const fields: RecordFields = {
    type: input.type, name: qualifiedName, content: input.content,
    ttl: proxy ? 1 : input.ttl, proxied: proxy,
    ...(input.type === 'MX' ? { priority: input.priority } : {}),
  };
  const original = editingRecord.value;
  if (!original?.id) {
    await writeRecord(async (scope) => ({
      record: await api.dns.createRecord.mutate({ ...scope, ...fields }),
      message: 'DNS record added.',
    }), true);
    return;
  }

  const recordId = original.id;
  const changes = {
    ...(fields.type !== original.type ? { type: fields.type } : {}),
    ...(fields.name !== original.name ? { name: fields.name } : {}),
    ...(fields.content !== original.content ? { content: fields.content } : {}),
    ...(fields.ttl !== original.ttl ? { ttl: fields.ttl } : {}),
    ...(fields.proxied !== original.proxied ? { proxied: fields.proxied } : {}),
    ...(fields.priority !== undefined && fields.priority !== original.priority ? { priority: fields.priority } : {}),
  };
  if (Object.keys(changes).length === 0) {
    closeRecordEditor();
    return;
  }
  await writeRecord(async (scope) => ({
    record: await api.dns.updateRecord.mutate({ ...scope, recordId, changes }),
    message: 'DNS record saved.',
  }), true);
}

async function removeRecord(record: ZoneRecord): Promise<void> {
  const recordId = record.id;
  if (!recordId || !window.confirm(`Delete ${record.type} ${record.name} (${record.content})? This takes effect immediately.`)) return;
  await writeRecord(async (scope) => {
    await api.dns.deleteRecord.mutate({ ...scope, recordId });
    return { removedId: recordId, message: 'DNS record deleted.' };
  });
}

watch([slug, primaryDomain], () => {
  closeRecordEditor();
  selectedZoneId.value = '';
  records.value = null;
  void load();
}, { immediate: true });

/*
 * Debounced: the address field is typed into a character at a time, and
 * Cloudflare rate limits. The button is never gated on this, so a slow or
 * failed preview costs the user nothing.
 */
let planTimer: ReturnType<typeof setTimeout> | undefined;
watch([serverIpv4, proxied, repointStale], () => {
  if (loading.value) return;
  clearTimeout(planTimer);
  planTimer = setTimeout(() => void refreshPlan(), 500);
});
onUnmounted(() => clearTimeout(planTimer));
</script>

<template>
  <div class="space-y-4">
    <LoadingBlock v-if="loading" class="h-40 rounded-card bg-surface" />

    <template v-else>
      <AlertMessage v-if="error">{{ error }}</AlertMessage>
      <AlertMessage v-if="notice" tone="success">{{ notice }}</AlertMessage>

      <!--
        No token that can see this domain: nothing else on this tab can work,
        so this is the whole screen rather than a notice above it.
      -->
      <section v-if="!connection?.connected" class="card p-5">
        <div class="flex items-start gap-3">
          <span
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border
                   border-line bg-brand-soft/50 text-brand-bright"
            aria-hidden="true"
          >
            <CloudCog :size="19" />
          </span>
          <div class="min-w-0 flex-1">
            <h3 class="text-base font-semibold text-ink">
              {{ isSubdomain ? 'Connect Cloudflare on the parent website' : 'Connect Cloudflare for this website' }}
            </h3>
            <p v-if="isSubdomain" class="mt-1 text-sm text-ink-muted">
              This subdomain uses the Cloudflare token already connected to its parent website.
              Connect Cloudflare there first; this page will then manage only
              <span class="font-mono text-ink">{{ primaryDomain || 'this subdomain' }}</span>
              without changing the parent website or its files.
              <RouterLink
                v-if="parentSlug"
                :to="`/sites/${parentSlug}/dns`"
                class="ml-1 text-brand-bright hover:underline"
              >
                Open the parent DNS tab
              </RouterLink>
            </p>
            <p v-else class="mt-1 text-sm text-ink-muted">
              DNS and HTTPS certificates for
              <span class="font-mono text-ink">{{ primaryDomain || 'this website' }}</span>
              are managed through the Cloudflare account the domain lives in. A token only
              reaches the domains of the account that made it, so each website has its own
              &mdash; websites in the same account can share one.
            </p>
          </div>
        </div>

        <HowTo v-if="!isSubdomain" title="Creating the token in Cloudflare" class="mt-5">
          <li>
            Open
            <a
              href="https://dash.cloudflare.com/profile/api-tokens"
              target="_blank"
              rel="noreferrer noopener"
            >
              Cloudflare &rarr; My Profile &rarr; API Tokens
              <ExternalLink :size="11" class="inline" aria-hidden="true" />
            </a>
            while signed in to the account that holds
            <strong>{{ primaryDomain || 'this domain' }}</strong
            >.
          </li>
          <li>Select <strong>Create Token</strong>, then <strong>Create Custom Token</strong>.</li>
          <li>
            Under Permissions add these rows, using all three dropdowns on each. The middle
            dropdown offers both Zone and DNS, and only DNS grants access to records:
            <ul class="mt-1.5 space-y-1">
              <li v-for="row in CLOUDFLARE_TOKEN_PERMISSION_ROWS" :key="row.resource">
                <code class="rounded bg-sunken px-1.5 py-0.5 text-ink">
                  {{ row.group }} &rarr; {{ row.resource }} &rarr; {{ row.level }}
                </code>
                <span v-if="row.resource === 'Zone Settings'" class="ml-1 text-xs text-ink-faint">
                  &mdash; only for the SSL tab; DNS works without it
                </span>
              </li>
            </ul>
          </li>
          <li>
            Under Zone Resources choose <strong>Include &rarr; Specific zone</strong> and pick
            <strong>{{ primaryDomain || 'this domain' }}</strong
            >. Including only what this website needs means a leaked token cannot touch your
            other domains.
          </li>
          <li>
            Leave <strong>Client IP Address Filtering</strong> empty. &ldquo;Use my IP&rdquo;
            fills in the address of the computer you are sitting at, which locks this server
            out of the token.
          </li>
          <li>
            Create the token and copy it. Cloudflare shows it once, and the panel keeps it
            encrypted on this server.
          </li>
        </HowTo>

        <form v-if="!isSubdomain" class="mt-4 space-y-3" @submit.prevent="connectToken">
          <div>
            <label for="cf-site-token" class="label">API token</label>
            <input
              id="cf-site-token"
              v-model="token"
              type="password"
              autocomplete="off"
              class="field font-mono"
              placeholder="Paste the token you just created"
            />
          </div>

          <button
            type="submit"
            class="btn btn-primary"
            :disabled="tokenBusy || token.trim().length < 10"
          >
            {{ tokenBusy ? 'Checking\u2026' : 'Connect Cloudflare' }}
          </button>
        </form>
      </section>

      <template v-else>
        <!-- Which token is in use, and how to change it. -->
        <section class="card flex flex-wrap items-center gap-x-3 gap-y-2 p-4">
          <span class="h-1.5 w-1.5 rounded-full bg-ok" aria-hidden="true" />
          <span class="text-sm text-ink">
            {{
              connection.source === 'site'
                ? 'Using this website\u2019s own Cloudflare token'
                : 'Using this website\u2019s parent Cloudflare token'
            }}
          </span>
          <span class="min-w-0 flex-1 truncate text-xs text-ink-faint">
            {{ connection.message }}
          </span>
          <button
            v-if="connection.source === 'site'"
            type="button"
            class="btn btn-ghost btn-sm"
            :disabled="tokenBusy"
            @click="forgetToken"
          >
            Remove this token
          </button>
        </section>

        <section class="card p-5">
          <h3 class="text-sm font-semibold text-ink">
            {{ isSubdomain ? 'Point this subdomain at the server' : 'Point this domain at the server' }}
          </h3>
          <p v-if="isSubdomain" class="mt-1 text-sm text-ink-muted">
            Creates or updates only the A record for
            <span class="font-mono text-ink">{{ primaryDomain || 'this subdomain' }}</span>.
            It does not create <span class="font-mono text-ink">www</span>, change the parent
            website&rsquo;s records, or touch any site files.
          </p>
          <p v-else class="mt-1 text-sm text-ink-muted">
            Creates or updates the records that make
            <span class="font-mono text-ink">{{ primaryDomain || 'your domain' }}</span>
            and its <span class="font-mono text-ink">www</span> reach this machine. Safe to run
            again: it updates rather than duplicates.
          </p>

          <AlertMessage v-if="!zone" tone="warning" class="mt-4">
            <span class="font-mono">{{ primaryDomain }}</span> is not in your Cloudflare account.
            Add the domain to Cloudflare first, then come back.
          </AlertMessage>

          <div v-else class="mt-4 space-y-4">
            <div class="flex flex-wrap items-end gap-3">
              <div class="min-w-48">
                <label for="server-ip" class="label">This server's public address</label>
                <input
                  id="server-ip"
                  v-model="serverIpv4"
                  class="field font-mono"
                  placeholder="203.0.113.10"
                  inputmode="numeric"
                />
                <p class="hint">Detected from this server. Change it if your host gave you another.</p>
              </div>

              <label class="mb-1 flex items-center gap-2 text-sm text-ink-muted">
                <input v-model="proxied" type="checkbox" />
                Route traffic through Cloudflare
              </label>

              <button
                type="button"
                class="btn btn-primary mb-1"
                :disabled="!looksLikeIpv4 || busy || recordBusy || !!draft"
                @click="pointHere"
              >
                <RefreshCw v-if="busy" :size="15" class="animate-spin" aria-hidden="true" />
                {{ busy ? 'Applying\u2026' : 'Point domain here' }}
              </button>
            </div>

            <label v-if="!isSubdomain" class="flex items-start gap-2 text-sm text-ink-muted">
              <input v-model="repointStale" type="checkbox" class="mt-0.5" />
              <span>
                Also move other names that still point at the old server
                <span class="block text-xs text-ink-faint">
                  Things like <span class="font-mono">mail</span>,
                  <span class="font-mono">ftp</span> and
                  <span class="font-mono">webmail</span>, if they currently resolve to whatever
                  this domain resolved to before.
                </span>
              </span>
            </label>

            <!--
              What the button will do, before it does it. A domain moved from
              another host arrives with records that must be deleted rather than
              edited, and that is not something to spring on someone.
            -->
            <AlertMessage v-if="planError" tone="warning">{{ planError }}</AlertMessage>

            <LoadingBlock v-else-if="planning" class="h-16 rounded-lg bg-sunken" :icon-size="16" />

            <p v-else-if="plan && pending.length === 0" class="text-sm text-ok">
              Nothing to change &mdash; this domain already points at this server.
            </p>

            <div v-else-if="plan" class="rounded-lg border border-line bg-sunken/60 p-3">
              <p class="text-xs font-semibold uppercase tracking-wide text-ink-faint">
                What this will change in {{ plan.zone }}
              </p>
              <ul class="mt-2 space-y-1.5">
                <li
                  v-for="(change, index) in pending"
                  :key="`${change.record.type}-${change.record.name}-${index}`"
                  class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm"
                >
                  <span
                    class="rounded px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide"
                    :class="{
                      'bg-ok-soft text-ok': change.action === 'create',
                      'bg-brand-soft text-brand-bright': change.action === 'update',
                      'bg-danger-soft text-danger': change.action === 'delete',
                    }"
                  >
                    {{ change.action === 'create' ? 'Add' : change.action === 'update' ? 'Change' : 'Delete' }}
                  </span>
                  <span class="font-mono text-ink">
                    {{ change.record.type }} {{ change.record.name }}
                  </span>
                  <span
                    v-if="change.action !== 'delete'"
                    class="font-mono text-xs text-ink-muted"
                  >
                    &rarr; {{ change.record.content }}
                  </span>
                  <span class="w-full text-xs text-ink-faint">{{ change.reason }}</span>
                </li>
              </ul>
            </div>
          </div>
        </section>

        <section v-if="recordZone" class="card">
          <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3">
            <h3 class="text-sm font-semibold text-ink">
              Records in <span class="break-all font-mono text-brand-bright">{{ recordZone.name }}</span>
            </h3>
            <div class="flex flex-wrap items-center gap-2">
              <select
                v-if="zones.length > 1"
                class="field max-w-full"
                aria-label="Cloudflare zone"
                :value="recordZone.id"
                :disabled="recordsLoading || recordBusy || !!draft"
                @change="selectRecordZone(($event.target as HTMLSelectElement).value)"
              >
                <option v-for="entry in zones" :key="entry.id" :value="entry.id">{{ entry.name }}</option>
              </select>
              <Tooltip text="Refresh DNS records">
                <button type="button" class="btn btn-ghost btn-sm" aria-label="Refresh DNS records" :disabled="recordsLoading || recordBusy || !!draft" @click="loadRecords">
                  <RefreshCw :size="15" aria-hidden="true" />
                </button>
              </Tooltip>
              <button type="button" class="btn btn-primary btn-sm" :disabled="recordsLoading || recordBusy || busy || !!draft" @click="openRecordEditor()">
                <Plus :size="15" aria-hidden="true" /> Add record
              </button>
            </div>
          </div>

          <form v-if="draft" class="space-y-4 border-b border-line px-5 py-4" @submit.prevent="saveRecord">
            <h4 class="text-sm font-semibold text-ink">{{ editingRecord ? 'Edit DNS record' : 'New DNS record' }}</h4>
            <div class="grid gap-3 sm:grid-cols-2">
              <label class="label">
                Type
                <select v-model="draft.type" class="field mt-1" :disabled="recordBusy">
                  <option v-for="type in DnsRecordType.options" :key="type" :value="type">{{ type }}</option>
                </select>
              </label>
              <label class="label">
                Name
                <input v-model="draft.name" class="field mt-1" type="text" autocomplete="off" spellcheck="false" maxlength="255" required :disabled="recordBusy" />
              </label>
              <label class="label sm:col-span-2">
                Value
                <input
                  v-model="draft.content"
                  class="field mt-1"
                  type="text"
                  autocomplete="off"
                  spellcheck="false"
                  maxlength="2048"
                  required
                  :disabled="recordBusy"
                  :placeholder="draft.type === 'SRV' ? '10 5 443 sip.example.com' : draft.type === 'CAA' ? '0 issue &quot;letsencrypt.org&quot;' : undefined"
                />
              </label>
              <label class="label">
                TTL (seconds, 1 for automatic)
                <input v-model.number="draft.ttl" class="field mt-1" type="number" min="1" max="86400" required :disabled="recordBusy || (draft.proxied && proxyableType(draft.type))" />
              </label>
              <label v-if="draft.type === 'MX'" class="label">
                Priority
                <input v-model.number="draft.priority" class="field mt-1" type="number" min="0" max="65535" required :disabled="recordBusy" />
              </label>
            </div>
            <label v-if="proxyableType(draft.type)" class="flex items-center gap-2 text-sm text-ink">
              <input v-model="draft.proxied" type="checkbox" :disabled="recordBusy" />
              Route traffic through Cloudflare
            </label>
            <div class="flex flex-wrap gap-2">
              <button type="submit" class="btn btn-primary btn-sm" :disabled="recordBusy">{{ recordBusy ? 'Saving...' : 'Save record' }}</button>
              <button type="button" class="btn btn-ghost btn-sm" :disabled="recordBusy" @click="closeRecordEditor">Cancel</button>
            </div>
          </form>

          <AlertMessage v-if="recordError" tone="danger" class="m-4">{{ recordError }}</AlertMessage>
          <LoadingBlock v-if="recordsLoading && records === null" class="h-24" />
          <EmptyState
            v-else-if="records?.length === 0"
            :icon="Globe2"
            title="No records for this website yet"
            description="This zone has no records within the website's configured domains."
            flush
          />

          <div v-else-if="records?.length" class="overflow-x-auto">
          <table class="w-full text-sm">
            <thead>
              <tr class="text-left text-xs uppercase tracking-wide text-ink-faint">
                <th class="px-5 py-2 font-medium">Type</th>
                <th class="px-5 py-2 font-medium">Name</th>
                <th class="px-5 py-2 font-medium">Points to</th>
                <th class="px-5 py-2 font-medium">TTL</th>
                <th class="px-5 py-2 font-medium">Cloudflare</th>
                <th class="px-5 py-2"><span class="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line">
              <tr
                v-for="record in records"
                :key="record.id ?? record.name"
                class="transition-colors hover:bg-white/[0.03]"
              >
                <td class="px-5 py-2.5">
                  <span
                    class="rounded-md bg-brand-soft px-1.5 py-0.5 font-mono text-xs
                           text-brand-bright"
                  >
                    {{ record.type }}
                  </span>
                </td>
                <td class="px-5 py-2.5 font-mono text-ink">{{ record.name }}</td>
                <td class="max-w-xs truncate px-5 py-2.5 font-mono text-ink-muted" :title="record.content">
                  <template v-if="record.type === 'MX' && record.priority !== undefined">{{ record.priority }} </template>
                  {{ record.content }}
                </td>
                <td class="whitespace-nowrap px-5 py-2.5 text-xs text-ink-muted">
                  {{ record.ttl === 1 ? 'Auto' : `${record.ttl}s` }}
                </td>
                <td class="px-5 py-2.5 text-xs text-ink-muted">
                  <Tooltip v-if="record.id && canToggleProxy(record)" :text="record.proxied ? 'Switch to DNS only' : 'Enable Cloudflare proxy'">
                    <button
                      type="button"
                      role="switch"
                      class="btn btn-ghost btn-sm whitespace-nowrap"
                      :aria-label="`Cloudflare proxy for ${record.type} ${record.name} (${record.content})`"
                      :aria-checked="record.proxied"
                      :disabled="recordBusy || recordsLoading || busy || !!draft"
                      @click="toggleRecordProxy(record)"
                    >
                      <Cloud v-if="record.proxied" :size="15" class="text-brand-bright" aria-hidden="true" />
                      <CloudOff v-else :size="15" aria-hidden="true" />
                      {{ record.proxied ? 'Proxied' : 'DNS only' }}
                    </button>
                  </Tooltip>
                  <span v-else>DNS only</span>
                </td>
                <td class="whitespace-nowrap px-5 py-2.5 text-right">
                  <Tooltip v-if="record.id && DnsRecordType.safeParse(record.type).success" :text="`Edit ${record.name}`">
                    <button
                      type="button"
                      class="rounded-md p-1.5 text-ink-faint hover:bg-brand-soft hover:text-brand-bright"
                      :aria-label="`Edit ${record.type} ${record.name} (${record.content})`"
                      :disabled="recordBusy || recordsLoading || busy || !!draft"
                      @click="openRecordEditor(record)"
                    >
                      <Pencil :size="14" aria-hidden="true" />
                    </button>
                  </Tooltip>
                  <Tooltip v-if="record.id" :text="`Delete ${record.name}`">
                    <button
                      type="button"
                      class="rounded-md p-1.5 text-ink-faint hover:bg-danger-soft hover:text-danger"
                      :aria-label="`Delete ${record.type} ${record.name} (${record.content})`"
                      :disabled="recordBusy || recordsLoading || busy || !!draft"
                      @click="removeRecord(record)"
                    >
                      <Trash2 :size="14" aria-hidden="true" />
                    </button>
                  </Tooltip>
                </td>
              </tr>
            </tbody>
          </table>
          </div>
        </section>
      </template>
    </template>
  </div>
</template>
