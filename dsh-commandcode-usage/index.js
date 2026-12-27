/**
 * @local/dsh-commandcode-usage — Host half.
 *
 * Reads the Command Code account usage (plan, credits, the 5-hour and weekly
 * window limits, and the billing period's tokens and cost) and serves it to the
 * browser over one authenticated read-only route, `/api/commandcode-usage`.
 *
 * The panel deliberately asks for no second key: it resolves the same credential
 * reference the CommandCode LLM provider is configured with (`apiKeyEnv`,
 * `COMMANDCODE_API_KEY` by default) through `ctx.credentials`, so the value
 * never reaches the browser and a rotated key applies on the next read.
 *
 * Upstream routes (the Command Code "alpha" API the official CLI uses):
 *   GET /alpha/whoami?limits=1
 *   GET /alpha/billing/credits
 *   GET /alpha/billing/subscriptions
 *   GET /alpha/usage/summary?since=<periodStart>
 *
 * Command Code moved GOAT to model-dependent effective allowances (for example
 * DeepSeek V4.1 Flash is advertised at up to $100) while the account endpoints
 * still return only the remaining wallet. The plan table below is a default
 * for the usage bar; `monthlyCredits` in the row config wins, and the server's
 * remaining/purchased/free balances are always authoritative for the balance.
 *
 * The bundle imports nothing, so a linked local directory works without
 * installing packages into the profile.
 */

/** Registered plugin name. */
export const name = 'commandcode-usage'

/** Services required before this plugin can activate. */
export const inject = ['credentials', 'connection']

/** Authenticated route serving the panel's data, below Connection's `/api` mount. */
const USAGE_PATH = '/api/commandcode-usage'

/**
 * Effective monthly allowance per plan id. GOAT is model-dependent and is
 * advertised as up to $100 (DeepSeek V4.1 Flash); pin `monthlyCredits` in the
 * row config if an account or promotion has a different nominal allowance.
 */
const PLAN_CREDITS = {
  'individual-go': 10,
  'individual-go-v1': 10,
  'individual-goat': 100,
  'individual-pro': 30,
  'individual-pro-v1': 80,
  'individual-provider': 15,
  'individual-max': 150,
  'individual-ultra': 300,
  'teams-pro': 40,
}

/** Display label per plan id. */
const PLAN_LABELS = {
  'individual-go': 'Go',
  'individual-go-v1': 'Go',
  'individual-goat': 'GOAT',
  'individual-pro': 'Pro',
  'individual-pro-v1': 'Pro',
  'individual-provider': 'Provider',
  'individual-max': 'Max',
  'individual-ultra': 'Ultra',
  'teams-pro': 'Teams Pro',
}

/** Longest plan id first, so `individual-pro-v1` wins over `individual-pro`. */
const PLAN_IDS = Object.keys(PLAN_CREDITS).sort((a, b) => b.length - a.length)

/** Upstream calls time out well inside the panel's own patience. */
const UPSTREAM_TIMEOUT_MS = 12_000

/**
 * Resolve one plan id to its display label and total monthly credits.
 * @param planId - upstream plan id.
 * @returns the plan identity.
 */
function planOf(planId) {
  const id = String(planId).toLowerCase().replace(/_/g, '-')
  const match = PLAN_IDS.find(candidate => id.startsWith(candidate))
  if (match === undefined) return { id: String(planId), label: String(planId), monthlyCredits: null }
  return { id: String(planId), label: PLAN_LABELS[match], monthlyCredits: PLAN_CREDITS[match] }
}

/**
 * Read one configuration number inside a range.
 * @param value - candidate value.
 * @param fallback - value used when the candidate is not a finite number.
 * @param min - lowest accepted value.
 * @param max - highest accepted value.
 * @returns the resolved number.
 */
function numberOf(value, fallback, min, max) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

/**
 * Call one Command Code route with the stored key.
 * @param baseUrl - API origin.
 * @param path - route including its query string.
 * @param apiKey - the account's API key.
 * @returns the decoded JSON body.
 * @throws when the route refuses the key or answers something other than JSON.
 */
async function upstream(baseUrl, path, apiKey) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  })
  const text = await response.text()
  if (!response.ok) {
    const error = new Error(`command code ${path} answered ${response.status}`)
    error.code = response.status === 401 || response.status === 403 ? 'not-authenticated' : 'upstream-failed'
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`command code ${path} answered unparsable JSON`)
  }
}

/**
 * Normalize one limit window.
 * @param value - the upstream window object.
 * @returns the panel window, or null when the plan has none.
 */
function limitWindow(value) {
  if (value === undefined || value === null) return null
  const resetAt = Number(value.resetAt)
  return {
    used: Number(value.used ?? 0),
    cap: Number(value.cap ?? 0),
    exceeded: value.exceeded === true,
    resetAt: Number.isFinite(resetAt) && resetAt > 0 ? resetAt : null,
  }
}

/**
 * Normalize everything the panel shows into one payload.
 * @param whoami - `/alpha/whoami` body.
 * @param credits - `/alpha/billing/credits` body.
 * @param subscription - `/alpha/billing/subscriptions` body.
 * @param summary - `/alpha/usage/summary` body.
 * @returns the panel snapshot.
 */
export function project(whoami, credits, subscription, summary, options = {}) {
  const planData = subscription?.data ?? null
  const plan = typeof planData?.planId === 'string' ? planOf(planData.planId) : null
  const wallets = credits?.credits ?? null
  const monthly = Math.max(0, Number(wallets?.monthlyCredits ?? 0))
  const purchased = Math.max(0, Number(wallets?.purchasedCredits ?? 0))
  const free = Math.max(0, Number(wallets?.freeCredits ?? 0))
  const remaining = monthly + purchased + free
  const spent = Math.max(0, Number(summary?.totalCost ?? 0))
  const charged = Math.max(0, Number(summary?.totalCredits ?? spent))
  const configured = Number(options.monthlyCredits)
  const allowanceOverride = Number.isFinite(configured) && configured > 0 ? configured : null
  const nominal = allowanceOverride ?? plan?.monthlyCredits ?? null
  // The pool the panel divides by: an active plan's effective allowance when
  // known, otherwise what is left plus what this period already consumed.
  const pool = planData?.status === 'active' && nominal !== null
    ? Math.max(nominal, monthly) + purchased + free
    : remaining + spent
  const used = Math.max(0, pool - remaining)
  const usedPercent = pool > 0 ? Math.min(100, Math.max(0, (used / pool) * 100)) : 0
  const periodEnd = typeof planData?.currentPeriodEnd === 'string' ? planData.currentPeriodEnd : null
  const renewAt = periodEnd === null ? Number.NaN : Date.parse(periodEnd)
  const now = Date.now()
  const daysLeft = Number.isNaN(renewAt) ? null : Math.max(0, Math.ceil((renewAt - now) / 86_400_000))
  const windowLimits = credits?.windowLimits ?? null
  return {
    account: {
      name: typeof whoami?.user?.name === 'string' ? whoami.user.name : null,
      userName: typeof whoami?.user?.userName === 'string' ? whoami.user.userName : null,
      email: typeof whoami?.user?.email === 'string' ? whoami.user.email : null,
    },
    plan: plan === null ? null : {
      ...plan,
      monthlyCredits: nominal,
      allowanceOverridden: allowanceOverride !== null,
      status: typeof planData.status === 'string' ? planData.status : null,
      periodStart: typeof planData.currentPeriodStart === 'string' ? planData.currentPeriodStart : null,
      periodEnd,
      cancelAtPeriodEnd: planData.cancelAtPeriodEnd === true,
    },
    credits: {
      monthly,
      purchased,
      free,
      remaining,
      used,
      spent,
      charged,
      pool,
      usedPercent,
      threshold: Number(wallets?.creditThreshold ?? 0),
      belowThreshold: wallets?.belowThreshold === true,
    },
    limits: {
      limited: windowLimits?.limited === true,
      fiveHour: limitWindow(windowLimits?.fiveHour),
      weekly: limitWindow(windowLimits?.weekly),
    },
    sandbox: credits?.sandboxAccess === true || credits?.sandboxMinutes
      ? {
          access: credits.sandboxAccess === true,
          usedMinutes: Number(credits.sandboxMinutes?.usedMinutes ?? 0),
          limitMinutes: Number(credits.sandboxMinutes?.limitMinutes ?? 0),
          overageUsd: Number(credits.sandboxMinutes?.overageUsd ?? 0),
          resetAt: Number(credits.sandboxMinutes?.resetAt ?? 0) || null,
        }
      : null,
    moat: credits?.moat && typeof credits.moat === 'object'
      ? {
          interval: typeof credits.moat.interval === 'string' ? credits.moat.interval : null,
          currentPeriodEnd: Number(credits.moat.currentPeriodEnd ?? 0) || null,
          cancelAtPeriodEnd: credits.moat.cancelAtPeriodEnd === true,
          savingsTotalUsd: Number(credits.moat.savingsTotalUsd ?? 0),
          discounts: Array.isArray(credits.moat.discounts)
            ? credits.moat.discounts
                .filter(entry => entry && typeof entry.modelId === 'string' && Number.isFinite(Number(entry.percentOff)))
                .map(entry => ({ modelId: entry.modelId, percentOff: Number(entry.percentOff) }))
            : [],
        }
      : null,
    usage: {
      totalCount: Number(summary?.totalCount ?? 0),
      completedCount: Number(summary?.completedCount ?? 0),
      failedCount: Number(summary?.failedCount ?? 0),
      successRate: Number(summary?.successRate ?? 0),
      tokensIn: Number(summary?.totalTokensIn ?? 0),
      tokensOut: Number(summary?.totalTokensOut ?? 0),
      tokens: Number(summary?.totalTokens ?? 0),
      periodBasis: typeof summary?.periodBasis === 'string' ? summary.periodBasis : null,
    },
    daysLeft,
    renewAt: Number.isNaN(renewAt) ? null : renewAt,
    fetchedAt: now,
  }
}

/**
 * Mount the read-only usage route and keep its cached snapshot.
 * @param ctx - Host plugin context (`credentials`, `connection`).
 * @param config - the row's config.
 */
export function apply(ctx, config = {}) {
  const apiKeyEnv = typeof config.apiKeyEnv === 'string' && config.apiKeyEnv.length > 0
    ? config.apiKeyEnv
    : 'COMMANDCODE_API_KEY'
  const baseUrl = String(config.apiBaseUrl ?? 'https://api.commandcode.ai').replace(/\/+$/, '')
  const cacheMs = numberOf(config.cacheSeconds, 20, 0, 3600) * 1000
  const staleMs = Math.max(cacheMs, numberOf(config.staleSeconds, 600, 0, 86_400) * 1000)
  const configuredMonthlyCredits = config.monthlyCredits === undefined || config.monthlyCredits === null
    ? null
    : numberOf(config.monthlyCredits, NaN, 0, 1_000_000)
  let snapshot = null
  let fetchedAt = 0
  let inflight = null

  /** Run one upstream round trip and normalize the result. */
  const read = async () => {
    // Resolution is per call: a rotated key reaches the next read, no restart.
    const hit = await ctx.credentials.resolve(apiKeyEnv)
    const apiKey = hit?.value
    if (typeof apiKey !== 'string' || apiKey === '') {
      const failure = new Error(`credential ${apiKeyEnv} is not configured`)
      failure.code = 'not-authenticated'
      throw failure
    }
    const whoami = await upstream(baseUrl, '/alpha/whoami?limits=1', apiKey)
    const credits = await upstream(baseUrl, '/alpha/billing/credits', apiKey)
    const subscription = await upstream(baseUrl, '/alpha/billing/subscriptions', apiKey)
    const since = subscription?.data?.currentPeriodStart
    const summary = await upstream(
      baseUrl,
      typeof since === 'string'
        ? `/alpha/usage/summary?since=${encodeURIComponent(since)}`
        : '/alpha/usage/summary',
      apiKey,
    )
    return project(whoami, credits, subscription, summary, { monthlyCredits: configuredMonthlyCredits })
  }

  /**
   * Read once, reusing a fresh snapshot and coalescing concurrent callers.
   * @param force - bypass the cache window.
   * @returns the panel payload, or an explicit failure.
   */
  const load = async (force) => {
    if (snapshot !== null && !force && Date.now() - fetchedAt < cacheMs) {
      return { ok: true, cached: true, value: snapshot }
    }
    if (inflight === null) inflight = read().finally(() => { inflight = null })
    try {
      const value = await inflight
      snapshot = value
      fetchedAt = Date.now()
      return { ok: true, cached: false, value }
    } catch (error) {
      // A transient upstream failure keeps the page readable from the last good
      // read instead of blanking it; the client marks that answer as stale.
      if (snapshot !== null && Date.now() - fetchedAt < staleMs) {
        return { ok: true, cached: true, stale: true, value: snapshot }
      }
      return {
        ok: false,
        error: {
          code: typeof error?.code === 'string' ? error.code : 'upstream-failed',
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }

  // An exact Fetch route below Connection's `/api` mount: the shared carrier
  // admits the request (Host/Origin fence plus the browser credential) and only
  // an owner Peer reaches this function, so no second authentication is added.
  ctx.effect(() => ctx.connection.fetch.register({
    path: USAGE_PATH,
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const url = new URL(request.url)
      const payload = await load(url.searchParams.get('refresh') === '1')
      return Response.json(payload, { headers: { 'cache-control': 'no-store' } })
    },
  }), 'commandcode-usage: usage route')
}
