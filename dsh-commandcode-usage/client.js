window.__ModuleLoader__.load({
  id: '@local/dsh-commandcode-usage',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useState } = React

    /** Read route the Host half owns; document-relative, like every Host route. */
    const ROUTE = 'api/commandcode-usage'
    /** One read a minute while the section stays mounted. */
    const POLL_MS = 60_000
    /** Locale namespace this feature owns its copy in. */
    const NS = 'commandcodeUsage'

    /** English dictionary; kept in step with `locale/en.json`. */
    const en = {
      nav: 'Command Code',
      intro: 'Live plan and usage for the Command Code account behind this profile\u2019s API key.',
      usage: 'Usage',
      left: 'left',
      allowanceUsed: '{amount} of allowance used (estimated)',
      noAllowance: 'No active allowance to chart; showing account balance and usage cost only.',
      charged: 'Credits charged',
      renewsIn: 'renews in {days} days',
      renewsToday: 'renews today',
      noRenewal: 'no renewal scheduled',
      fiveHour: '5-hour limit',
      weekly: 'Weekly limit',
      notLimited: 'Not limited on this plan',
      resets: 'Resets {at}',
      exceeded: 'Exceeded',
      usedShare: '{percent}% of the period allowance used',
      pool: '{amount} allowance',
      tokens: 'Tokens',
      requests: 'Requests',
      successRate: 'Success rate',
      usageCost: 'Usage cost',
      updatedAt: 'Updated {time}',
      stale: 'From the last successful read',
      active: 'Active',
      inactive: 'Inactive',
      loading: 'Loading usage\u2026',
      refreshing: 'Refreshing',
      refresh: 'Refresh',
      retry: 'Retry',
      needKey: 'The CommandCode provider has no API key yet. Add one in Settings \u2192 Models, then refresh.',
      failed: 'Could not read usage: {message}',
      canceled: 'This plan is set to cancel at the end of the current period.',
      unknownAccount: 'Command Code account',
      noEmail: 'No email on file',
      openSite: 'Open commandcode.ai',
    }

    /** Chinese dictionary; kept in step with `locale/zh.json`. */
    const zh = {
      nav: 'Command Code',
      intro: '当前档案 API Key 所对应的 Command Code 账户套餐与用量。',
      usage: '用量',
      left: '剩余',
      allowanceUsed: '额度已用 {amount}（估算）',
      noAllowance: '没有可用的生效周期额度，仅显示账户余额与用量花费。',
      charged: '实际扣费额度',
      renewsIn: '{days} 天后续费',
      renewsToday: '今天续费',
      noRenewal: '无续费计划',
      fiveHour: '5 小时限额',
      weekly: '每周限额',
      notLimited: '该套餐无此限额',
      resets: '{at} 重置',
      exceeded: '已超出',
      usedShare: '已用掉本周期配额 {percent}%',
      pool: '配额 {amount}',
      tokens: 'Token',
      requests: '请求数',
      successRate: '成功率',
      usageCost: '用量花费',
      updatedAt: '更新于 {time}',
      stale: '显示的是上次成功读取的结果',
      active: '生效中',
      inactive: '未生效',
      loading: '正在读取用量\u2026',
      refreshing: '刷新中',
      refresh: '刷新',
      retry: '重试',
      needKey: 'CommandCode 提供方还没有 API Key。请先在设置 \u2192 模型中添加，然后刷新。',
      failed: '读取用量失败：{message}',
      canceled: '该套餐将在当前周期结束时取消。',
      unknownAccount: 'Command Code 账户',
      noEmail: '未记录邮箱',
      openSite: '打开 commandcode.ai',
    }

    /** Meter colours, in the order a period fills up. */
    const TONE = {
      done: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
    }

    /**
     * @param percent - spent share of the period allowance, 0-100.
     * @returns the meter colour token.
     */
    function toneOf(percent) {
      if (percent >= 100) return TONE.error
      if (percent >= 80) return TONE.warn
      return TONE.done
    }

    /**
     * @param value - dollar amount.
     * @returns the amount with two decimals, or an em dash.
     */
    function money(value) {
      const amount = Number(value)
      return Number.isFinite(amount) ? `$${amount.toFixed(2)}` : '\u2014'
    }

    /**
     * @param value - a count.
     * @returns the count with thousands separators, or an em dash.
     */
    function count(value) {
      const amount = Number(value)
      return Number.isFinite(amount) ? Math.round(amount).toLocaleString() : '\u2014'
    }

    /**
     * @param value - epoch milliseconds.
     * @param locale - active locale id.
     * @param withTime - include the clock time.
     * @returns the local date, or an em dash.
     */
    function when(value, locale, withTime) {
      if (value === null || value === undefined) return '\u2014'
      const parsed = new Date(Number(value))
      if (Number.isNaN(parsed.getTime())) return '\u2014'
      const options = withTime === true
        ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
        : { month: 'short', day: 'numeric' }
      try {
        return new Intl.DateTimeFormat(locale, options).format(parsed)
      } catch {
        return parsed.toISOString()
      }
    }

    /**
     * Read the usage route: one request at a time, last answer wins.
     * @returns the current state and a forced-refresh action.
     */
    function useUsage() {
      const [state, setState] = useState({ phase: 'loading' })
      const [generation, setGeneration] = useState(0)
      const load = useMemo(() => {
        let current = 0
        return async (force) => {
          const mine = ++current
          setState(previous => (previous.phase === 'loading' ? previous : { ...previous, refreshing: true }))
          try {
            const response = await fetch(`${ROUTE}${force === true ? '?refresh=1' : ''}`, {
              headers: { accept: 'application/json' },
              credentials: 'same-origin',
            })
            const payload = await response.json()
            if (mine !== current) return
            if (payload?.ok !== true) {
              setState({ phase: 'failed', error: payload?.error ?? { code: 'unknown', message: `HTTP ${response.status}` } })
              return
            }
            setState({ phase: 'ready', data: payload.value, stale: payload.stale === true, refreshing: false })
          } catch (error) {
            if (mine !== current) return
            setState({
              phase: 'failed',
              error: { code: 'transport', message: error instanceof Error ? error.message : String(error) },
            })
          }
        }
      }, [generation])
      useEffect(() => {
        void load(false)
        const timer = window.setInterval(() => { void load(false) }, POLL_MS)
        return () => { window.clearInterval(timer) }
      }, [load])
      // Disposal: a remount (locale switch included) starts a fresh read rather
      // than reusing an answer fetched under the previous binding.
      useEffect(() => () => { setGeneration(value => value + 1) }, [])
      return { state, refresh: () => load(true) }
    }

    /** One allowance bar with its reset caption and share. */
    function Meter({ t, limit, locale }) {
      const cap = Number(limit?.cap ?? 0)
      const used = Number(limit?.used ?? 0)
      const percent = cap > 0 ? Math.min(100, Math.max(0, (used / cap) * 100)) : 0
      return h('div', { className: 'ccu_meter' },
        h('div', {
          className: 'ccu_bar',
          role: 'progressbar',
          'aria-valuenow': Math.round(percent),
          'aria-valuemin': 0,
          'aria-valuemax': 100,
        }, h('span', { className: 'ccu_barFill', style: { width: `${percent}%`, background: toneOf(percent) } })),
        h('div', { className: 'ccu_meterFoot' },
          h('span', null, limit?.resetAt === null || limit?.resetAt === undefined
            ? ''
            : t('resets', { at: when(limit.resetAt, locale, true) })),
          h('span', { className: 'ccu_meterRight' },
            limit?.exceeded === true ? h('span', { className: 'ccu_exceeded' }, t('exceeded')) : null,
            h('span', null, `${Math.round(percent)}%`))))
    }

    /** A label/value row. */
    function Row({ label, value }) {
      return h('div', { className: 'ccu_row' },
        h('span', { className: 'ccu_rowLabel' }, label),
        h('span', { className: 'ccu_rowValue' }, value))
    }

    /** A placeholder with the footprint of the value it replaces. */
    function Skeleton({ width }) {
      return h('span', { className: 'ccu_skeleton', style: { width }, 'aria-hidden': true }, '\u00a0')
    }

    /** The panel's stylesheet. It rides inside the section, so unmounting removes it. */
    const STYLES = `
      .ccu_section { display: flex; flex-direction: column; gap: 12px; max-width: 720px; color: var(--dsw-alias-label-primary); }
      .ccu_title { margin: 0; font-size: 18px; font-weight: 600; }
      .ccu_subtitle { margin: 8px 0 0; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
      .ccu_intro { margin: 0; font-size: 13px; line-height: 1.55; color: var(--dsw-alias-label-tertiary); }
      .ccu_caption { margin: 0; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
      .ccu_card { display: flex; flex-direction: column; gap: 12px; padding: 16px;
        border: 0.5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-xl);
        background: var(--dsw-alias-settings-card-fill); }
      .ccu_identity { display: flex; align-items: center; gap: 12px; }
      .ccu_avatar { display: inline-flex; align-items: center; justify-content: center; flex: none;
        width: 36px; height: 36px; border-radius: 999px; corner-shape: round;
        background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary);
        font-size: 14px; font-weight: 600; }
      .ccu_identityCopy { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
      .ccu_name { font-size: 15px; font-weight: 600; line-height: 1.4; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .ccu_email { font-size: 12px; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .ccu_meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
      .ccu_badge { padding: 1px 8px; border-radius: 999px; corner-shape: round; font-size: 11px; font-weight: 600;
        background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); }
      .ccu_dot { width: 6px; height: 6px; border-radius: 999px; background: var(--dsw-alias-state-success-primary); }
      .ccu_sep { color: var(--dsw-alias-border-l3); }
      .ccu_button { display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 12px; flex: none;
        border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); font: inherit;
        font-size: 13px; background: transparent; color: var(--dsw-alias-label-primary); cursor: pointer; }
      .ccu_button:disabled { opacity: .5; cursor: default; }
      .ccu_button:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
      @media (hover: hover) { .ccu_button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); } }
      .ccu_buttonGlyph { color: var(--dsw-alias-label-tertiary); }
      .ccu_headline { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; }
      .ccu_amount { font-size: 28px; font-weight: 600; line-height: 1.2; letter-spacing: -.01em; }
      .ccu_amountSuffix { font-size: 13px; color: var(--dsw-alias-label-tertiary); }
      .ccu_headlineMeta { margin-left: auto; font-size: 13px; color: var(--dsw-alias-label-secondary); }
      .ccu_bar { position: relative; display: block; height: 6px; border-radius: 999px; overflow: hidden;
        background: var(--dsw-alias-bg-layer-1); }
      .ccu_barLg { height: 8px; }
      .ccu_barFill { position: absolute; inset: 0 auto 0 0; border-radius: 999px; transition: width .25s ease; }
      .ccu_barLegend { display: flex; justify-content: space-between; gap: 12px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
      .ccu_divider { height: 1px; background: var(--dsw-alias-border-l2); }
      .ccu_row { display: flex; align-items: baseline; gap: 8px; font-size: 13px; }
      .ccu_rowLabel { color: var(--dsw-alias-label-secondary); }
      .ccu_rowValue { margin-left: auto; font-weight: 500; }
      .ccu_window { display: flex; flex-direction: column; gap: 6px; }
      .ccu_meter { display: flex; flex-direction: column; gap: 6px; }
      .ccu_meterFoot { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
      .ccu_meterRight { display: inline-flex; align-items: center; gap: 8px; }
      .ccu_exceeded { color: var(--dsw-alias-state-error-primary); }
      .ccu_skeleton { display: inline-block; height: 12px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-skeleton); }
      .ccu_loading { font-size: 13px; color: var(--dsw-alias-label-tertiary); }
      .ccu_notice { display: flex; align-items: center; gap: 12px; padding: 10px 12px;
        border-radius: var(--dsw-radius-lg); font-size: 13px; background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-state-error-primary); }
      .ccu_noticeText { flex: 1; min-width: 0; }
      .ccu_footer { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
      .ccu_stale { color: var(--dsw-alias-state-warn-primary); }
      .ccu_link { margin-left: auto; color: var(--dsw-alias-link); text-decoration: none; }
      @media (hover: hover) { .ccu_link:hover { text-decoration: underline; } }
      @media (max-width: 480px) {
        .ccu_identity { flex-wrap: wrap; }
        .ccu_headlineMeta { margin-left: 0; }
      }
    `

    /**
     * The usage section.
     * @param props - the localized `t` seat, settings owner props, and injected hooks.
     * @returns the panel element tree.
     */
    function UsageSection({ t, useActiveLocale }) {
      const locale = useActiveLocale(value => value)
      const { state, refresh } = useUsage()
      const busy = state.refreshing === true
      const data = state.phase === 'ready' ? state.data : null
      const loading = state.phase === 'loading'
      const hasProgress = data !== null && data.credits.allowanceActive === true && Number.isFinite(Number(data.credits.usedPercent))
      const percent = hasProgress ? Number(data.credits.usedPercent) : 0
      const tone = toneOf(percent)
      const chargedDiffers = data !== null && Math.abs(Number(data.credits.creditsCharged) - Number(data.credits.usageCost)) > 0.005
      const account = data?.account ?? null
      const identity = account?.name ?? account?.userName ?? null
      const plan = data?.plan ?? null
      const daysLeft = data?.daysLeft ?? null
      const onRefresh = () => { void refresh() }
      const windows = data === null ? [] : [
        h('div', { key: 'five', className: 'ccu_window' },
          Row({
            label: t('fiveHour'),
            value: data.limits.fiveHour === null
              ? t('notLimited')
              : `${money(data.limits.fiveHour.used)} / ${money(data.limits.fiveHour.cap)}`,
          }),
          data.limits.fiveHour === null ? null : Meter({ t, limit: data.limits.fiveHour, locale })),
        h('div', { key: 'weekly', className: 'ccu_window' },
          Row({
            label: t('weekly'),
            value: data.limits.weekly === null
              ? t('notLimited')
              : `${money(data.limits.weekly.used)} / ${money(data.limits.weekly.cap)}`,
          }),
          data.limits.weekly === null ? null : Meter({ t, limit: data.limits.weekly, locale })),
      ]
      return h('section', { className: 'ccu_section', 'aria-label': t('nav') },
        h('style', null, STYLES),
        h('h2', { className: 'ccu_title' }, t('nav')),
        h('p', { className: 'ccu_intro' }, t('intro')),

        state.phase === 'failed'
          ? h('div', { className: 'ccu_notice', role: 'alert' },
            h('span', { className: 'ccu_noticeText' }, state.error?.code === 'not-authenticated'
              ? t('needKey')
              : t('failed', { message: state.error?.message ?? '' })),
            h('button', { type: 'button', className: 'ccu_button', onClick: onRefresh, disabled: busy }, t('retry')))
          : null,

        h('div', { className: 'ccu_card' },
          h('div', { className: 'ccu_identity' },
            h('span', { className: 'ccu_avatar', 'aria-hidden': true },
              typeof identity === 'string' && identity.length > 0 ? identity.slice(0, 1).toUpperCase() : ''),
            h('div', { className: 'ccu_identityCopy' },
              h('span', { className: 'ccu_name' }, identity ?? (loading ? Skeleton({ width: '88px' }) : t('unknownAccount'))),
              h('span', { className: 'ccu_email' }, account?.email ?? (loading ? Skeleton({ width: '150px' }) : t('noEmail')))),
            h('button', {
              type: 'button',
              className: 'ccu_button',
              onClick: onRefresh,
              disabled: busy || loading,
              'aria-label': t(busy ? 'refreshing' : 'refresh'),
            },
            h('span', { className: 'ccu_buttonGlyph', 'aria-hidden': true }, '\u21bb'),
            t(busy ? 'refreshing' : 'refresh'))),
          h('div', { className: 'ccu_meta' },
            plan === null
              ? (loading ? Skeleton({ width: '200px' }) : null)
              : [
                h('span', { key: 'plan', className: 'ccu_badge' }, plan.label),
                h('span', { key: 'dot', className: 'ccu_dot', 'aria-hidden': true }),
                h('span', { key: 'status' }, t(plan.status === 'active' ? 'active' : 'inactive')),
                h('span', { key: 'sep', className: 'ccu_sep', 'aria-hidden': true }, '\u00b7'),
                h('span', { key: 'renew' }, daysLeft === null
                  ? t('noRenewal')
                  : daysLeft === 0 ? t('renewsToday') : t('renewsIn', { days: daysLeft })),
              ])),

        h('h3', { className: 'ccu_subtitle' }, t('usage')),

        h('div', { className: 'ccu_card' },
          h('div', { className: 'ccu_headline' },
            h('span', { className: 'ccu_amount', style: { color: tone } },
              data === null ? Skeleton({ width: '104px' }) : money(data.credits.remaining)),
            h('span', { className: 'ccu_amountSuffix' }, t('left')),
            data === null
              ? null
              : hasProgress
                ? h('span', { className: 'ccu_headlineMeta' }, t('allowanceUsed', { amount: money(data.credits.allowanceUsed) }))
                : null),

          hasProgress ? h('div', {
            className: 'ccu_bar ccu_barLg',
            role: 'progressbar',
            'aria-valuenow': Math.round(percent),
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-label': t('allowanceUsed', { amount: money(data.credits.allowanceUsed) }),
          }, h('span', { className: 'ccu_barFill', style: { width: `${percent}%`, background: tone } })) : null,
          data === null ? null : hasProgress
            ? h('div', { className: 'ccu_barLegend' },
                h('span', null, t('usedShare', { percent: Math.round(percent) })),
                h('span', null, t('pool', { amount: money(data.credits.allowance) })))
            : h('div', { className: 'ccu_barLegend' }, h('span', null, t('noAllowance'))),

          h('div', { className: 'ccu_divider' }),

          data === null
            ? h('div', { className: 'ccu_loading' }, t('loading'))
            : [
              ...windows,
              h('div', { key: 'div2', className: 'ccu_divider' }),
              Row({ key: 'tokens', label: t('tokens'), value: count(data.usage.tokens) }),
              Row({ key: 'requests', label: t('requests'), value: count(data.usage.totalCount) }),
              Row({ key: 'success', label: t('successRate'), value: `${Math.round(data.usage.successRate)}%` }),
              Row({ key: 'cost', label: t('usageCost'), value: money(data.credits.usageCost) }),
              ...(chargedDiffers
                ? [Row({ key: 'charged', label: t('charged'), value: money(data.credits.creditsCharged) })]
                : []),
            ],

          h('div', { className: 'ccu_footer' },
            h('span', null, data === null ? '' : t('updatedAt', { time: when(data.fetchedAt, locale, true) })),
            state.phase === 'ready' && state.stale === true
              ? h('span', { className: 'ccu_stale' }, t('stale'))
              : null,
            h('a', {
              className: 'ccu_link',
              href: 'https://commandcode.ai/',
              target: '_blank',
              rel: 'noreferrer',
            }, t('openSite')))),

        plan?.cancelAtPeriodEnd === true
          ? h('p', { className: 'ccu_caption' }, t('canceled'))
          : null)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, 'en', en), 'commandcode-usage: English dictionary')
        ctx.effect(() => ctx.locale.register(NS, 'zh', zh), 'commandcode-usage: Chinese dictionary')
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'commandcode-usage',
          order: 30,
          label: () => ctx.locale.bind(NS)('nav'),
          locale: NS,
          inject: () => ({
            hooks: {
              // The face's translate seat reads the active locale at call time;
              // this hook only supplies the id date formatting needs.
              activeLocale: {
                getSnapshot: () => ctx.locale.getSnapshot().active,
                subscribe: listener => ctx.locale.subscribe(listener),
              },
            },
          }),
        }, UsageSection))
      },
    }
  },
})
