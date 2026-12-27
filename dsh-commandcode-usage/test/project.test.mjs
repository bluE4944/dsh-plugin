// Offline checks for Command Code usage normalization.
// Run from the plugin directory with: node test/project.test.mjs
import assert from 'node:assert/strict'
import { project } from '../index.js'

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
  moat: {
    interval: 'year',
    currentPeriodEnd: now + 365 * 86_400_000,
    cancelAtPeriodEnd: false,
    savingsTotalUsd: 12.5,
    discounts: [{ modelId: 'deepseek/deepseek-v4.1-flash', percentOff: 60 }, { bad: true }],
  },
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

// 1. Current GOAT offering: DeepSeek V4.1 Flash qualifies for the $100
// effective allowance; the remaining balance still comes from the API.
let result = project(whoami, credits, subscription, summary)
assert.equal(result.plan.label, 'GOAT')
assert.equal(result.plan.monthlyCredits, 100)
assert.equal(result.plan.allowanceOverridden, false)
assert.equal(result.credits.monthly, 4.5575)
assert.equal(result.credits.pool, 100)
assert.ok(Math.abs(result.credits.used - 95.4425) < 0.0001)
assert.equal(result.credits.spent, 70.8112)
assert.ok(Math.abs(result.credits.usedPercent - 95.4425) < 0.001)
assert.equal(result.credits.charged, 70.8112)
assert.equal(result.limits.fiveHour.cap, 14)
assert.equal(result.limits.weekly.cap, 35)
assert.deepEqual(result.moat.discounts, [{ modelId: 'deepseek/deepseek-v4.1-flash', percentOff: 60 }])
assert.equal(result.moat.interval, 'year')
assert.equal(result.sandbox.access, true)
assert.equal(result.sandbox.limitMinutes, 0)

// 2. Row-config override wins for an account whose nominal allowance differs.
result = project(whoami, credits, subscription, summary, { monthlyCredits: 80 })
assert.equal(result.plan.monthlyCredits, 80)
assert.equal(result.plan.allowanceOverridden, true)
assert.equal(result.credits.pool, 80)
assert.ok(Math.abs(result.credits.usedPercent - 94.3031) < 0.001)

// 3. Purchased/free credits extend the effective pool beyond the plan allowance.
const extended = structuredClone(credits)
extended.credits = { monthlyCredits: 4, purchasedCredits: 10, freeCredits: 2, creditThreshold: 1, belowThreshold: true }
result = project(whoami, extended, subscription, summary)
assert.equal(result.credits.remaining, 16)
assert.equal(result.credits.pool, 112)
assert.equal(result.credits.used, 96)
assert.ok(Math.abs(result.credits.usedPercent - ((112 - 16) / 112) * 100) < 0.001)

// 4. If the API reports more monthly credit than the nominal plan table (a
// promotion or rollover), the live server balance wins.
const richer = structuredClone(credits)
richer.credits.monthlyCredits = 105
result = project(whoami, richer, subscription, summary)
assert.equal(result.credits.pool, 105)
assert.ok(result.credits.usedPercent === 0)

// 5. Unknown plans and inactive subscriptions fall back to observed balances,
// never a fabricated hardcoded allowance.
const unknown = structuredClone(subscription)
unknown.data.planId = 'future-plan'
result = project(whoami, credits, unknown, summary)
assert.equal(result.plan.label, 'future-plan')
assert.equal(result.plan.monthlyCredits, null)
assert.ok(Math.abs(result.credits.pool - (4.5575 + 70.8112)) < 0.0001)

const inactive = structuredClone(subscription)
inactive.data.status = 'canceled'
result = project(whoami, credits, inactive, summary)
assert.ok(Math.abs(result.credits.pool - (4.5575 + 70.8112)) < 0.0001)

// 6. Empty/partial upstream payloads do not throw.
result = project(null, null, null, null)
assert.equal(result.plan, null)
assert.equal(result.credits.remaining, 0)
assert.equal(result.credits.usedPercent, 0)
assert.equal(result.limits.fiveHour, null)

console.log('project: all checks passed')
