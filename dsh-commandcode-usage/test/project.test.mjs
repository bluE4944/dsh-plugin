// Offline checks for Command Code usage normalization and config validation.
// Run from the plugin directory with: node test/project.test.mjs
import assert from 'node:assert/strict'
import { project, resolvePluginConfig } from '../index.js'

const now = Date.now()
const periodEnd = new Date(now + 2 * 86_400_000).toISOString()
const subscription = {
  data: {
    status: 'active',
    planId: 'individual-goat',
    currentPeriodStart: new Date(now - 28 * 86_400_000).toISOString(),
    currentPeriodEnd: periodEnd,
    cancelAtPeriodEnd: false,
  },
}
const whoami = { user: { name: 'Demo', userName: 'demo', email: 'demo@example.test' } }
const credits = {
  credits: { monthlyCredits: 4.5575, purchasedCredits: 0, freeCredits: 0, creditThreshold: 0, belowThreshold: false },
  windowLimits: {
    limited: true,
    fiveHour: { used: 0.0856, cap: 14, exceeded: false, resetAt: now + 3_600_000 },
    weekly: { used: 3.1522, cap: 35, exceeded: false, resetAt: now + 86_400_000 },
  },
  sandboxAccess: true,
  sandboxMinutes: { usedMinutes: 0, limitMinutes: 0, overageUsd: 0, resetAt: now + 86_400_000 },
  moat: { interval: 'year', discounts: [{ modelId: 'deepseek/deepseek-v4.1-flash', percentOff: 60 }] },
}
const summary = {
  totalCount: 100,
  completedCount: 100,
  failedCount: 0,
  successRate: 100,
  totalTokensIn: 1000,
  totalTokensOut: 200,
  totalTokens: 1200,
  totalCost: 70.8112,
  totalCredits: 70.8112,
  periodBasis: 'billing-period',
}

// 1. With no explicit allowance, GOAT does not inherit a hardcoded $100 (or
// any other) quota. The panel keeps the API's real remaining balance and cost
// and has no fabricated percentage.
let result = project(whoami, credits, subscription, summary)
assert.equal(result.plan.id, 'individual-goat')
assert.equal(result.plan.label, 'GOAT')
assert.equal(result.plan.monthlyCredits, undefined)
assert.equal(result.credits.allowance, null)
assert.equal(result.credits.allowanceSource, 'none')
assert.equal(result.credits.allowanceActive, false)
assert.equal(result.credits.allowanceUsed, null)
assert.equal(result.credits.usedPercent, null)
assert.equal(result.credits.remaining, 4.5575)
assert.equal(result.credits.usageCost, 70.8112)
assert.equal(result.credits.creditsCharged, 70.8112)
assert.equal(result.credits.pool, undefined)
assert.equal(result.credits.used, undefined)
assert.equal(result.credits.spent, undefined)
assert.equal('sandbox' in result, false)
assert.equal('moat' in result, false)
assert.equal(result.limits.fiveHour.cap, 14)

// 2. An explicit allowance (for example GOAT + DeepSeek V4.1 Flash at $100)
// charts plan usage only: remaining comes from the API, while allowanceUsed is
// explicitly derived as allowance - monthlyRemaining and labeled as estimated.
result = project(whoami, credits, subscription, summary, { allowance: 100 })
assert.equal(result.plan.monthlyCredits, undefined)
assert.equal(result.credits.allowance, 100)
assert.equal(result.credits.allowanceSource, 'config')
assert.equal(result.credits.allowanceActive, true)
assert.ok(Math.abs(result.credits.allowanceUsed - 95.4425) < 0.0001)
assert.ok(Math.abs(result.credits.usedPercent - 95.4425) < 0.001)
assert.equal(result.credits.remaining, 4.5575)
assert.equal(result.credits.usageCost, 70.8112)

// 3. Purchased/free credits are extra balances, not part of the plan allowance
// denominator. They raise remaining by $12 without changing plan percentage.
const extended = structuredClone(credits)
extended.credits = { monthlyCredits: 4, purchasedCredits: 10, freeCredits: 2, creditThreshold: 1, belowThreshold: true }
result = project(whoami, extended, subscription, summary, { allowance: 100 })
assert.equal(result.credits.extra, 12)
assert.equal(result.credits.remaining, 16)
assert.equal(result.credits.allowance, 100)
assert.equal(result.credits.allowanceUsed, 96)
assert.equal(result.credits.usedPercent, 96)

// 4. A live monthly balance above the configured nominal allowance clamps the
// plan usage at zero; no negative used or >0% progress is fabricated.
const richer = structuredClone(credits)
richer.credits.monthlyCredits = 105
result = project(whoami, richer, subscription, summary, { allowance: 100 })
assert.equal(result.credits.remaining, 105)
assert.equal(result.credits.allowanceUsed, 0)
assert.equal(result.credits.usedPercent, 0)

// 5. Plan labels match exact normalized ids only; unknown/legacy suffixes do
// not inherit another plan's label or any allowance.
assert.equal(project(whoami, credits, { data: { status: 'active', planId: 'individual-goat-legacy' } }, summary).plan.label, 'individual-goat-legacy')
assert.equal(project(whoami, credits, { data: { status: 'active', planId: 'individual_go_v1' } }, summary).plan.label, 'Go')
result = project(whoami, credits, { data: { status: 'active', planId: 'future-plan' } }, summary)
assert.equal(result.plan.label, 'future-plan')
assert.equal(result.credits.allowanceActive, false)
assert.equal(result.credits.usedPercent, null)

// 6. Inactive/canceled subscriptions still report real balances and cost, but
// a configured allowance is not charted as active.
const inactive = structuredClone(subscription)
inactive.data.status = 'canceled'
result = project(whoami, credits, inactive, summary, { allowance: 100 })
assert.equal(result.credits.allowance, 100)
assert.equal(result.credits.allowanceActive, false)
assert.equal(result.credits.allowanceUsed, null)
assert.equal(result.credits.usedPercent, null)
assert.equal(result.credits.remaining, 4.5575)
assert.equal(result.credits.usageCost, 70.8112)

// 7. totalCost and totalCredits remain distinct API facts, never conflated.
const differing = { ...summary, totalCost: 70.8112, totalCredits: 55.25 }
result = project(whoami, credits, subscription, differing, { allowance: 100 })
assert.equal(result.credits.usageCost, 70.8112)
assert.equal(result.credits.creditsCharged, 55.25)
assert.equal(result.credits.allowanceUsed, 95.4425)

// 8. Empty/partial upstream payloads do not throw.
result = project(null, null, null, null)
assert.equal(result.plan, null)
assert.equal(result.credits.remaining, 0)
assert.equal(result.credits.allowance, null)
assert.equal(result.credits.allowanceUsed, null)
assert.equal(result.credits.usedPercent, null)
assert.equal(result.credits.usageCost, 0)
assert.equal(result.limits.fiveHour, null)

// 9. Row config validation happens once, explicitly. Omitted/null means no
// nominal allowance; invalid values fail loudly instead of falling back to a
// guessed quota.
assert.deepEqual(resolvePluginConfig({}), { monthlyCredits: null, cacheSeconds: 20, staleSeconds: 600 })
assert.equal(resolvePluginConfig({ monthlyCredits: null }).monthlyCredits, null)
assert.equal(resolvePluginConfig({ monthlyCredits: 100 }).monthlyCredits, 100)
assert.equal(resolvePluginConfig({ monthlyCredits: 10_000_000 }).monthlyCredits, 10_000_000)
for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '100', true, {}, [], 10_000_001]) {
  assert.throws(() => resolvePluginConfig({ monthlyCredits: invalid }), TypeError)
}

console.log('project: all checks passed')
