/**
 * Shared provider-kit adapter: this plugin's own facts, mapped onto the
 * protocol-neutral `ProviderContract` of `dsh-provider-kit`.
 *
 * The kit is a CONTRACT, not a second implementation of this provider: it
 * describes what any provider can say (accounts, quota, usage, catalog) and
 * keeps the registry that a shared hub UI reads. This module therefore holds
 * no logic of its own — every method translates a fact the plugin already
 * knows into the kit's vocabulary, and every fact that the plugin cannot know
 * is OMITTED rather than invented.
 *
 * Two omissions are deliberate and load-bearing:
 *
 *   - `usage` is absent. The upstream publishes ONE aggregate per period, not
 *     a daily series, so a `UsageSeries[]` would have to be fabricated. The
 *     contract says to omit an unsupported method instead of throwing, and
 *     the shared UI then renders an empty state instead of a wrong chart.
 *   - `maxOutputTokens` is absent per catalog model. The upstream publishes
 *     one global output cap, not a per-model one; repeating the global cap on
 *     every row would state it as a per-model fact.
 *
 * The module is Cordis-free like the adapter: the host facts arrive through
 * injected thunks, so node tests can drive it directly.
 *
 * @module dsh-commandcode-provider/provider-contract
 */

import type {
  ProviderAccount,
  CredentialSource,
  ProviderContract,
  ProviderModel,
  QuotaSnapshot,
  QuotaWindow,
  RegistrationDisposer,
} from 'dsh-provider-kit'
import type { CommandCodeAccountSlot, ResolvedAccount } from './accounts.ts'
import type { CommandCodeUsageReport } from './usage-types.ts'
import type { CommandCodeAccountsReport } from './usage-wire.ts'
import { modelPriceTable } from './model-prices.ts'
import type { CommandCodeModelPrice } from './price-types.ts'

/** The provider id this plugin publishes under; matches the route name. */
export const COMMAND_CODE_PROVIDER_ID = 'commandcode'

/**
 * The shared kit, loaded at runtime.
 *
 * The kit is an OPTIONAL dependency: a profile that has not installed it must
 * still boot this provider. The module is therefore fetched lazily and a
 * failure is reported as "no kit", never as a broken plugin. Once the kit is
 * published to a registry, the optional peer in `package.json` installs it
 * automatically and this path succeeds without any code change.
 */
export type ProviderKitModule = typeof import('dsh-provider-kit')

/**
 * Fetch the shared kit, or report that it is absent.
 *
 * @returns the kit module, or `undefined` when it cannot be loaded.
 */
export async function loadProviderKit(): Promise<ProviderKitModule | undefined> {
  try {
    return await import('dsh-provider-kit')
  } catch {
    return undefined
  }
}

/** One catalog row, reduced to what the contract needs. */
export interface CommandCodeContractModel {
  /** Catalog model id. */
  id: string
  /** Display name. */
  name: string
  /** Effective context window in tokens; null when the upstream published none. */
  contextWindow: number | null
  /** Whether the model accepts image input. */
  images: boolean
  /** Reasoning efforts the model exposes; empty when it exposes none. */
  efforts: readonly unknown[]
}

/** Everything the adapter needs from the host; all seams are injected. */
export interface CommandCodeProviderContractDeps {
  /** The provider id to publish; defaults to {@link COMMAND_CODE_PROVIDER_ID}. */
  providerId?: string
  /** Every configured account slot, including slots without a resolvable key. */
  slots(): readonly CommandCodeAccountSlot[]
  /** The slots that currently resolve a key, with their rotation state. */
  describeAccounts(): Promise<readonly ResolvedAccount[]>
  /** The per-account usage report (credits, windows, plan). */
  usageReports(): Promise<CommandCodeAccountsReport>
  /** The live model catalog. */
  listAnalysisModels(): Promise<readonly CommandCodeContractModel[]>
}

/**
 * The credential origin of one slot, in the contract's vocabulary.
 *
 * The precedence follows how the pool actually resolves a key: a literal key
 * from the composition config wins, then the credential reference, then the
 * official CLI auth file (the default slot only).
 */
interface CredentialOrigin {
  source: CredentialSource
  detail: string
}

/**
 * The reference name of one slot, read defensively.
 *
 * `CredentialRef` is an opaque handle, so it is not assumed to be a string:
 * a branded string, an object carrying a name, and a bare string all reach
 * this helper, and only the first two carry a readable name.
 */
function credentialRefName(ref: unknown): string | undefined {
  if (typeof ref === 'string') return ref === '' ? undefined : ref
  if (ref !== null && typeof ref === 'object') {
    const record = ref as Record<string, unknown>
    for (const key of ['name', 'id', 'ref'] as const) {
      const value = record[key]
      if (typeof value === 'string' && value !== '') return value
    }
  }
  return undefined
}

/** Where one slot's credential comes from. */
function credentialOrigin(slot: CommandCodeAccountSlot): CredentialOrigin {
  if (slot.literal !== undefined) return { source: 'settings', detail: 'config.apiKey' }
  const refName = credentialRefName(slot.ref)
  if (refName !== undefined) return { source: 'settings', detail: refName }
  if (slot.allowAuthFile) return { source: 'file', detail: '~/.commandcode/auth.json' }
  return { source: 'other', detail: 'unconfigured' }
}

/**
 * The contract's lifecycle state for one slot.
 *
 * A slot without a resolvable key is `unknown` — the provider cannot say
 * anything about a credential it never saw. A rotation mark maps onto the
 * contract's vocabulary by its own meaning: a 429 mark and a cooldown mark
 * both mean "backed off for now" (`cooldown`), while a 401 mark means the
 * credential itself is unusable (`disabled`).
 */
function accountStatus(account: ResolvedAccount | undefined): ProviderAccount['status'] {
  if (account === undefined) return 'unknown'
  const state = account.state
  if (state === undefined) return 'active'
  if (state.kind === 'disabled') return 'disabled'
  return 'cooldown'
}

/** ISO timestamp for a millisecond epoch; undefined when the epoch is unset. */
function isoAt(millis: number | undefined): string | undefined {
  if (millis === undefined || !Number.isFinite(millis) || millis <= 0) return undefined
  const date = new Date(millis)
  const time = date.getTime()
  return Number.isFinite(time) ? date.toISOString() : undefined
}

/**
 * One metered window, in the contract's vocabulary.
 *
 * A reported window with `cap === 0` is UNCAPPED spend, so it carries
 * `limit: null` — a limit of zero would read as "nothing left" and a shared
 * progress bar drawn from it would be a lie.
 */
function windowOf(
  kind: QuotaWindow['kind'],
  label: string,
  used: number,
  cap: number,
  resetAt: number | undefined,
): QuotaWindow {
  const window: QuotaWindow = { kind, label, used: Math.max(0, used), limit: cap > 0 ? cap : null }
  const resetsAt = isoAt(resetAt)
  if (resetsAt !== undefined) window.resetsAt = resetsAt
  return window
}

/**
 * The quota windows one account's report carries.
 *
 * The monthly window exists only when BOTH halves are known: the plan's
 * monthly credit total (the limit) and the reported remaining balance. A
 * missing balance is not a consumed one, so an unreported balance yields no
 * window at all rather than a full one.
 */
function windowsOf(report: CommandCodeUsageReport): QuotaWindow[] {
  const windows: QuotaWindow[] = []
  const credits = report.credits
  if (credits?.fiveHour !== undefined) {
    const five = credits.fiveHour
    windows.push(windowOf('hour', '5-hour', five.used, five.cap, five.resetAt))
  }
  if (credits?.weekly !== undefined) {
    const weekly = credits.weekly
    windows.push(windowOf('week', 'Weekly', weekly.used, weekly.cap, weekly.resetAt))
  }
  const limit = report.plan?.monthlyCredits ?? null
  const balanceReported = credits !== undefined && credits.monthlyReported !== false
  if (limit !== null && limit > 0 && balanceReported && credits !== undefined) {
    const remaining = Math.max(0, credits.monthlyCredits)
    const used = Math.max(0, limit - remaining)
    const window: QuotaWindow = { kind: 'month', label: 'Monthly', used, limit }
    const resetsAt = isoAt(report.plan?.currentPeriodEnd)
    if (resetsAt !== undefined) window.resetsAt = resetsAt
    windows.push(window)
  }
  return windows
}

/** The price row for one catalog model, matched on the catalog id first. */
function priceOf(modelId: string, rows: readonly CommandCodeModelPrice[]): CommandCodeModelPrice | undefined {
  return rows.find(row => row.id === modelId) ?? rows.find(row => row.slug === modelId)
}

/**
 * Build the provider contract for this plugin.
 *
 * The returned object carries only the methods this provider can honestly
 * answer; `usage` is deliberately absent (see the module comment). The kit
 * module is passed in rather than imported, because the kit is optional and
 * the contract revision must come from the very kit build that will read it.
 */
export function createProviderContract(
  deps: CommandCodeProviderContractDeps,
  kit: ProviderKitModule,
): ProviderContract {
  const providerId = deps.providerId ?? COMMAND_CODE_PROVIDER_ID
  const identity = { id: providerId, title: 'Command Code' }

  return {
    identity,
    contractVersion: kit.PROVIDER_CONTRACT_VERSION,

    async accounts(): Promise<ProviderAccount[]> {
      const resolved = await deps.describeAccounts()
      const bySlot = new Map(resolved.map(account => [account.slot.id, account]))
      return deps.slots().map((slot) => {
        const account = bySlot.get(slot.id)
        const origin = credentialOrigin(slot)
        return {
          id: slot.id,
          label: slot.label,
          status: accountStatus(account),
          credentialSource: origin.source,
          credentialDetail: origin.detail,
        }
      })
    },

    async quota(accountId?: string): Promise<QuotaSnapshot[]> {
      const report = await deps.usageReports()
      const capturedAt = new Date().toISOString()
      const snapshots: QuotaSnapshot[] = []
      for (const entry of report.accounts) {
        if (accountId !== undefined && entry.id !== accountId) continue
        const windows = windowsOf(entry.report)
        // A snapshot without a window says nothing; the shared UI would draw
        // an empty quota card where "no quota published" is the honest answer.
        if (windows.length === 0) continue
        const snapshot: QuotaSnapshot = {
          providerId,
          accountId: entry.id,
          windows,
          capturedAt,
        }
        const plan = entry.report.plan?.name
        if (plan !== undefined && plan !== '') snapshot.plan = plan
        snapshots.push(snapshot)
      }
      return snapshots
    },

    async catalog(): Promise<ProviderModel[]> {
      const models = await deps.listAnalysisModels()
      const rows = modelPriceTable().models
      return models.map((model) => {
        const price = priceOf(model.id, rows)
        const entry: ProviderModel = {
          id: model.id,
          title: model.name,
          vision: model.images,
          reasoning: model.efforts.length > 0,
          available: true,
        }
        if (model.contextWindow !== null) entry.contextWindow = model.contextWindow
        if (price !== undefined) {
          entry.inputPricePerMillion = price.inputCost
          entry.outputPricePerMillion = price.outputCost
        }
        return entry
      })
    },
  }
}

/**
 * Publish this provider's contract into the shared registry.
 *
 * The kit is optional, so a missing kit is NOT an error: the function then
 * resolves to `undefined` and the plugin keeps working without a shared
 * snapshot. The registry itself is process-wide and holds AT MOST ONE
 * registration per provider id, while a DSH process may mount this plugin
 * once per profile. The second mount therefore keeps the FIRST registration --
 * which reads the live config of whichever instance is serving -- instead of
 * throwing during plugin load and taking the whole provider down with it. The
 * duplicate mount's disposer is a no-op, so unmounting it does not withdraw
 * the registration the first mount still owns.
 *
 * @returns a disposer that withdraws the publication, or `undefined` when the
 *   kit is not installed. Calling a disposer twice is a no-op.
 */
export async function registerCommandCodeProvider(
  deps: CommandCodeProviderContractDeps,
): Promise<RegistrationDisposer | undefined> {
  const kit = await loadProviderKit()
  if (kit === undefined) return undefined
  try {
    return kit.registerProvider(createProviderContract(deps, kit))
  } catch (error) {
    if (error instanceof kit.ProviderRegistrationError && /already registered/.test(error.message)) {
      return () => undefined
    }
    throw error
  }
}
