/**
 * Shared provider-kit adapter tests (node:test, zero extra deps).
 *
 * The kit is a CONTRACT: a shared hub renders whatever a provider publishes,
 * so a wrong number here becomes a wrong bar on someone else's screen. The
 * cases below pin the three translations that can lie -- an account's state,
 * the monthly quota math, and the price of a catalog model -- plus the
 * lifecycle rule the registry depends on (one registration per provider id,
 * withdrawn by the disposer).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { providerRegistry } from 'dsh-provider-kit'
import * as providerKit from 'dsh-provider-kit'
import {
  COMMAND_CODE_PROVIDER_ID,
  createProviderContract,
  loadProviderKit,
  registerCommandCodeProvider,
  type CommandCodeProviderContractDeps,
} from '../src/provider-contract.ts'
import type { CommandCodeAccountSlot, ResolvedAccount } from '../src/accounts.ts'
import type { CommandCodeAccountsReport } from '../src/usage-wire.ts'
import { modelPriceTable } from '../src/model-prices.ts'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const RESET_AT = Date.UTC(2030, 0, 2, 3, 4, 5)

const SLOTS: CommandCodeAccountSlot[] = [
  { id: 'default', label: 'Default', ref: 'COMMANDCODE_API_KEY' as unknown as CommandCodeAccountSlot['ref'], allowAuthFile: true },
  { id: 'account-2', label: 'Account 2', literal: 'sk-literal', allowAuthFile: false },
  { id: 'account-3', label: 'Account 3', allowAuthFile: false },
]

const RESOLVED: ResolvedAccount[] = [
  { slot: SLOTS[0]!, key: 'sk-default', state: undefined },
  { slot: SLOTS[1]!, key: 'sk-second', state: { kind: 'disabled', cause: 'auth', reason: '401', until: 0 } },
]

const REPORT: CommandCodeAccountsReport = {
  accounts: [
    {
      id: 'default',
      label: 'Default',
      configured: true,
      active: true,
      mark: '',
      cooldownUntil: 0,
      report: {
        credits: {
          monthlyCredits: 40,
          purchasedCredits: 0,
          freeCredits: 0,
          monthlyReported: true,
          fiveHour: { used: 2, cap: 10, exceeded: false, resetAt: RESET_AT },
          weekly: { used: 5, cap: 0, exceeded: false, resetAt: 0 },
        },
        plan: {
          planId: 'individual-pro',
          name: 'Pro',
          status: 'active',
          monthlyCredits: 100,
          currentPeriodEnd: RESET_AT,
        },
        failures: [],
      },
    },
    {
      id: 'account-2',
      label: 'Account 2',
      configured: true,
      active: false,
      mark: 'invalid-credential',
      cooldownUntil: 0,
      // No credits and no plan: the upstream published nothing, so there is
      // no quota to publish here either.
      report: { failures: ['billing endpoint rejected the key'] },
    },
  ],
}

function deps(overrides: Partial<CommandCodeProviderContractDeps> = {}): CommandCodeProviderContractDeps {
  return {
    slots: () => SLOTS,
    describeAccounts: async () => RESOLVED,
    usageReports: async () => REPORT,
    listAnalysisModels: async () => [
      { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro', contextWindow: 393216, images: false, efforts: ['off', 'high', 'max'] },
      { id: 'unpriced/model', name: 'Unpriced', contextWindow: null, images: true, efforts: [] },
    ],
    ...overrides,
  }
}

test('the contract identifies the provider and declares the supported revision', () => {
  const contract = createProviderContract(deps(), providerKit)
  assert.equal(contract.identity.id, COMMAND_CODE_PROVIDER_ID)
  assert.equal(contract.identity.id, 'commandcode')
  assert.equal(contract.identity.title, 'Command Code')
  assert.equal(contract.contractVersion, 1)
  assert.match(contract.identity.id, /^[a-z0-9][a-z0-9-]*$/)
})

test('every slot becomes an account, and an unresolvable one stays unknown', async () => {
  const accounts = await createProviderContract(deps(), providerKit).accounts!()
  assert.equal(accounts.length, 3)
  assert.deepEqual(accounts.map(account => account.id), ['default', 'account-2', 'account-3'])
  // A slot whose key never resolved is NOT "disabled" -- the provider simply
  // has nothing to say about it.
  assert.equal(accounts[2]!.status, 'unknown')
  assert.equal(accounts[0]!.status, 'active')
  assert.equal(accounts[1]!.status, 'disabled')
  assert.equal(accounts[0]!.credentialSource, 'settings')
  assert.equal(accounts[0]!.credentialDetail, 'COMMANDCODE_API_KEY')
  // A literal key comes from the composition config, not from a reference.
  assert.equal(accounts[1]!.credentialSource, 'settings')
  assert.equal(accounts[1]!.credentialDetail, 'config.apiKey')
  assert.equal(accounts[2]!.credentialSource, 'other')
})

test('the quota mirrors the account card math, and an uncapped window stays uncapped', async () => {
  const snapshots = await createProviderContract(deps(), providerKit).quota!()
  // Only the account that actually published quota appears.
  assert.equal(snapshots.length, 1)
  const snapshot = snapshots[0]!
  assert.equal(snapshot.providerId, COMMAND_CODE_PROVIDER_ID)
  assert.equal(snapshot.accountId, 'default')
  assert.equal(snapshot.plan, 'Pro')
  assert.ok(!Number.isNaN(Date.parse(snapshot.capturedAt)))

  const monthly = snapshot.windows.find(window => window.kind === 'month')!
  assert.ok(monthly, 'the monthly window must be present')
  // 100 credits of allowance, 40 left => 60 used.
  assert.equal(monthly.limit, 100)
  assert.equal(monthly.used, 60)

  const fiveHour = snapshot.windows.find(window => window.kind === 'hour')!
  assert.equal(fiveHour.limit, 10)
  assert.equal(fiveHour.used, 2)
  assert.equal(fiveHour.resetsAt, new Date(RESET_AT).toISOString())

  const weekly = snapshot.windows.find(window => window.kind === 'week')!
  // `cap === 0` means UNCAPPED spend, not "nothing left": a limit of zero
  // would render a full progress bar.
  assert.equal(weekly.limit, null)
  assert.equal(weekly.used, 5)
  assert.equal(weekly.resetsAt, undefined)
})

test('an unreported monthly balance yields no monthly window at all', async () => {
  const unreported = structuredClone(REPORT)
  unreported.accounts[0]!.report.credits!.monthlyReported = false
  const snapshots = await createProviderContract(deps({ usageReports: async () => unreported }), providerKit).quota!()
  const monthly = snapshots[0]!.windows.find(window => window.kind === 'month')
  // "Not reported" is not "nothing left": there is no window to draw.
  assert.equal(monthly, undefined)
})

test('the catalog carries the price table rates for priced models only', async () => {
  const models = await createProviderContract(deps(), providerKit).catalog!()
  assert.equal(models.length, 2)
  const priced = models[0]!
  const row = modelPriceTable().models.find(entry => entry.id === 'deepseek/deepseek-v4-pro')!
  assert.ok(row, 'the fixture model must exist in the price table')
  assert.equal(priced.title, 'DeepSeek V4 Pro')
  assert.equal(priced.contextWindow, 393216)
  assert.equal(priced.inputPricePerMillion, row.inputCost)
  assert.equal(priced.outputPricePerMillion, row.outputCost)
  assert.equal(priced.vision, false)
  assert.equal(priced.reasoning, true)
  assert.equal(priced.available, true)
  // The upstream publishes one global output cap, not a per-model one.
  assert.equal(priced.maxOutputTokens, undefined)

  const unpriced = models[1]!
  assert.equal(unpriced.contextWindow, undefined)
  assert.equal(unpriced.inputPricePerMillion, undefined)
  assert.equal(unpriced.vision, true)
  assert.equal(unpriced.reasoning, false)
})

test('usage is omitted rather than fabricated', () => {
  // The upstream publishes one aggregate per period, not a daily series, so
  // the method is absent and the shared UI shows an empty state.
  assert.equal(createProviderContract(deps(), providerKit).usage, undefined)
})

test('the disposer withdraws the registration', async () => {
  const registry = providerRegistry()
  const id = 'commandcode-disposer-test'
  assert.equal(registry.has(id), false)
  const dispose = await registerCommandCodeProvider(deps({ providerId: id }))
  assert.ok(dispose, 'the kit is installed, so a registration must be published')
  assert.equal(registry.has(id), true)
  dispose()
  assert.equal(registry.has(id), false)
  // A second call is a no-op, not an error.
  dispose()
  assert.equal(registry.has(id), false)
})

test('a second mount of the same provider id does not take the plugin down', async () => {
  const registry = providerRegistry()
  const id = 'commandcode-duplicate-test'
  const first = await registerCommandCodeProvider(deps({ providerId: id }))
  const second = await registerCommandCodeProvider(deps({ providerId: id }))
  assert.ok(first)
  assert.ok(second)
  assert.equal(registry.has(id), true)
  second()
  // The duplicate mount's disposer must not withdraw the first mount's
  // registration.
  assert.equal(registry.has(id), true)
  first()
  assert.equal(registry.has(id), false)
})

test('the kit is loaded lazily, so a profile without it still boots the plugin', async () => {
  // The kit is an OPTIONAL peer. A static import would make the whole plugin
  // fail to load on a profile that has not installed it, so the module must
  // reach the kit only through a dynamic import.
  const source = readFileSync(fileURLToPath(new URL('../src/provider-contract.ts', import.meta.url)), 'utf8')
  const staticImports = source
    .split('\n')
    .filter(line => /^\s*import\s+(?!type\b)/.test(line) && /from\s+['"]dsh-provider-kit['"]/.test(line))
  assert.deepEqual(staticImports, [], 'the kit must not be imported statically')

  // The loader itself resolves the module when it is present.
  const kit = await loadProviderKit()
  assert.ok(kit, 'the kit is a devDependency, so the loader must find it')
  assert.equal(typeof kit.registerProvider, 'function')
})
