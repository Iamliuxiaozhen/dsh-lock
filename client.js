/**
 * Browser half of dsh-lock.
 *
 * The Client owns three surfaces: the lock screen that covers the application
 * until the password is accepted, the Settings page that manages the password
 * and the reasoning-effort policy, and a sidebar action that locks on demand.
 *
 * None of this is the security boundary. The Host refuses every request while
 * the lock is armed and this browser is not unlocked, so a tampered page cannot
 * read data by removing an overlay; the overlay exists to explain the refusal
 * and to accept the password.
 *
 * @module dsh-lock/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-lock',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState, useSyncExternalStore } = React
    // A portal is the only way out of the overlay seat's stacking context: the
    // seat is `position:absolute; z-index:20` inside the frame, while the mobile
    // sidebar drawer paints at 71 and would cover a lock card rendered inside it.
    const { createPortal } = require('react-dom')

    // ---- Copy -----------------------------------------------------------------

    const en = {
      lockedTitle: 'Locked',
      lockedBody: 'Enter your password to open this app.',
      password: 'Password',
      unlock: 'Unlock',
      unlocking: 'Unlocking…',
      lockNow: 'Lock now',
      lockedOut: 'Too many attempts. Try again in {seconds} seconds.',
      badPassword: 'That password is not correct.',
      sessionExpired: 'This session is no longer unlocked. Unlock the app again.',
      unavailable: 'The lock could not be loaded. Reload the page to retry.',
      nav: 'App lock',
      lockSection: 'Password lock',
      lockSectionBody: 'Ask for a password whenever the Web GUI opens. After unlocking, the app stays open in this browser until you close it or the idle timeout passes.',
      currentPassword: 'Current password',
      newPassword: 'New password',
      confirmPassword: 'Confirm new password',
      savePassword: 'Set password',
      changePassword: 'Change password',
      passwordSaved: 'Password saved.',
      passwordMismatch: 'The two passwords do not match.',
      passwordTooShort: 'Use at least 8 characters.',
      passwordTooLong: 'Use at most 512 characters.',
      idleTimeout: 'Lock after inactivity',
      idleTimeoutUnit: 'minutes',
      idleTimeoutHint: 'Zero keeps the app unlocked until the browser closes.',
      effortSection: 'Reasoning effort',
      effortSectionBody: 'Turn off reasoning levels you do not want to pay for. A disabled level cannot be selected, and a request that asks for one is lowered to the closest cheaper level that is still allowed.',
      effortEnabled: 'Restrict reasoning effort',
      effortScopeAll: 'All models',
      effortProvider: 'Provider',
      effortModel: 'Model',
      effortDisabled: 'Disabled levels',
      effortNoModels: 'No providers are configured yet.',
      effortUnavailable: 'This model advertises no reasoning levels.',
      effortNoSelection: 'Turn on the restriction to choose levels.',
      effortActiveLevels: 'Disabled: {levels}',
      removePassword: 'Remove password',
      removePasswordBody: 'Removing the password disables the lock and every effort restriction. Enter the current password to confirm.',
      removeConfirm: 'Remove',
      cancel: 'Cancel',
      saving: 'Saving…',
      saveFailed: 'Could not save. Try again.',
      retry: 'Retry',
      effortCatalogFailed: 'The model list could not be loaded, so no level can be chosen.',
    }

    const zh = {
      lockedTitle: '已锁定',
      lockedBody: '请输入密码以打开应用。',
      password: '密码',
      unlock: '解锁',
      unlocking: '正在解锁…',
      lockNow: '立即锁定',
      lockedOut: '尝试次数过多，请在 {seconds} 秒后重试。',
      badPassword: '密码不正确。',
      sessionExpired: '本次会话已不再处于解锁状态，请重新解锁。',
      unavailable: '无法读取锁定状态，请刷新页面重试。',
      nav: '应用锁',
      lockSection: '密码锁',
      lockSectionBody: '每次打开 Web GUI 时要求输入密码。解锁后，该浏览器会保持打开状态，直到关闭浏览器或超过闲置时间。',
      currentPassword: '当前密码',
      newPassword: '新密码',
      confirmPassword: '再次输入新密码',
      savePassword: '设置密码',
      changePassword: '修改密码',
      passwordSaved: '密码已保存。',
      passwordMismatch: '两次输入的密码不一致。',
      passwordTooShort: '至少需要 8 个字符。',
      passwordTooLong: '最多 512 个字符。',
      idleTimeout: '闲置后锁定',
      idleTimeoutUnit: '分钟',
      idleTimeoutHint: '设为 0 时，浏览器关闭前一直保持解锁。',
      effortSection: '推理等级',
      effortSectionBody: '关闭不想付费的推理等级。被关闭的档位将无法选择；若请求要求该档位，会自动降到仍然允许且最接近的低档位。',
      effortEnabled: '限制推理等级',
      effortScopeAll: '全部模型',
      effortProvider: '提供方',
      effortModel: '模型',
      effortDisabled: '禁用的档位',
      effortNoModels: '尚未配置任何提供方。',
      effortUnavailable: '当前模型未提供推理等级。',
      effortNoSelection: '开启限制后即可选择档位。',
      effortActiveLevels: '已禁用：{levels}',
      removePassword: '移除密码',
      removePasswordBody: '移除密码会同时关闭密码锁与全部推理等级限制。请输入当前密码以确认。',
      removeConfirm: '移除',
      cancel: '取消',
      saving: '正在保存…',
      saveFailed: '保存失败，请重试。',
      retry: '重试',
      effortCatalogFailed: '无法读取模型列表，暂时无法选择等级。',
    }

    const LOCALE_NS = 'dsh-lock'
    const IDLE_TIMEOUT_MAX = 1440

    // ---- Host bridge ----------------------------------------------------------

    /**
     * Call one lock route.
     * @param path - route path.
     * @param options - method and JSON body.
     * @returns the parsed body on success, or a coded refusal.
     */
    async function request(path, options = {}) {
      let response
      try {
        // The one place a network fault is turned into a coded refusal, so no
        // caller has to guard a request that cannot reject.
        response = await fetch(path, {
          method: options.method ?? 'GET',
          credentials: 'same-origin',
          headers: options.body === undefined ? {} : { 'content-type': 'application/json' },
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
        })
      } catch {
        return { ok: false, error: 'unavailable' }
      }
      let payload
      try {
        payload = await response.json()
      } catch {
        return { ok: false, error: 'unavailable' }
      }
      if (response.ok && payload?.ok === true) return payload
      return {
        ok: false,
        error: payload?.error ?? 'unavailable',
        retryAfterMs: payload?.retryAfterMs,
        reason: payload?.reason,
      }
    }

    /**
     * One store backing every surface.
     *
     * The lock screen and the Settings page must agree about whether a
     * password exists, so they read the same snapshot.
     */
    function createLockStore() {
      let snapshot = { status: 'loading', state: undefined }
      const listeners = new Set()
      const refresh = async () => {
        const result = await request('/dsh-lock/state')
        const next = result.ok === true
          ? { status: 'ready', state: result }
          : { status: 'error', state: undefined }
        const previous = snapshot
        snapshot = next
        if (previous !== next) for (const listener of [...listeners]) listener()
      }
      return {
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getSnapshot: () => snapshot,
        refresh,
        accept(next) {
          snapshot = { status: 'ready', state: next }
          for (const listener of [...listeners]) listener()
        },
      }
    }

    const store = createLockStore()
    /** Guards the one-time initial read against a re-render. */
    let started = false
    /**
     * Called after an unlock succeeds.
     *
     * The Host refused every API request while the page was locked, so the
     * connection is sitting in its retry backoff. Reconnecting now replaces
     * that wait, and the page loads its data as soon as the grant exists
     * instead of after the next scheduled retry.
     */
    let onUnlock = () => {}

    /**
     * Turn one refusal into a message the user can act on.
     *
     * Every surface shares this so a cooldown reads as a cooldown everywhere,
     * and an expired session asks the user to unlock instead of pretending the
     * password field it does not show is at fault.
     *
     * @param t - the `t` seat.
     * @param failure - coded refusal from the Host.
     * @returns the message, or undefined when there is nothing to say.
     */
    function refusalMessage(t, failure) {
      if (failure === undefined) return undefined
      if (failure.error === 'cooldown') {
        const seconds = Math.max(1, Math.ceil((failure.retryAfterMs ?? 30_000) / 1000))
        return t('lockedOut', { seconds })
      }
      if (failure.error === 'bad-password') return t('badPassword')
      if (failure.error === 'invalid-password') {
        return failure.reason === 'too-long' ? t('passwordTooLong') : t('passwordTooShort')
      }
      if (failure.error === 'locked') return t('sessionExpired')
      if (failure.error === 'not-locked') return undefined
      return t('saveFailed')
    }

    /** Read the state once per page from whichever surface mounts first. */
    function useLockSnapshot() {
      const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
      useEffect(() => {
        if (started) return
        started = true
        void store.refresh()
      }, [])
      return snapshot
    }

    // ---- Styles ---------------------------------------------------------------

    const STYLE_ID = 'dsh-lock/styles'
    const CSS = `
.dlock-veil{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;
  background:var(--dsw-alias-bg-base);padding:24px;box-sizing:border-box;overflow:auto}
.dlock-card{width:100%;max-width:360px;background:var(--dsw-alias-bg-layer-1);
  border:.5px solid var(--dsw-alias-border-l1);border-radius:14px;padding:28px 24px;box-sizing:border-box;
  display:flex;flex-direction:column;gap:14px}
.dlock-mark{width:36px;height:36px;color:var(--dsw-alias-brand-primary);display:block}
.dlock-title{font-size:18px;line-height:26px;font-weight:600;color:var(--dsw-alias-label-primary);margin:0}
.dlock-body{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);margin:0}
.dlock-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);display:block}
.dlock-input{width:100%;box-sizing:border-box;font:inherit;font-size:14px;line-height:20px;padding:8px 10px;
  color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);
  border:.5px solid var(--dsw-alias-border-l2);border-radius:8px}
.dlock-input:focus-visible{outline:none;border-color:var(--dsw-alias-brand-primary);
  box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary))}
.dlock-input:disabled{opacity:.6}
.dlock-button{font:inherit;font-size:14px;line-height:20px;padding:8px 14px;border-radius:8px;cursor:pointer;
  border:.5px solid transparent;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.dlock-button:disabled{opacity:.55;cursor:default}
.dlock-button.secondary{background:transparent;color:var(--dsw-alias-label-primary);
  border-color:var(--dsw-alias-border-l2)}
.dlock-button.danger{background:transparent;color:var(--dsw-alias-state-error-primary);
  border-color:var(--dsw-alias-state-error-primary)}
.dlock-button.block{width:100%}
.dlock-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);margin:0}
.dlock-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);margin:0}
.dlock-page{display:flex;flex-direction:column;gap:28px;max-width:640px}
.dlock-group{display:flex;flex-direction:column;gap:12px}
.dlock-group-title{font-size:15px;line-height:22px;font-weight:600;color:var(--dsw-alias-label-primary);margin:0}
.dlock-row{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.dlock-field{display:flex;flex-direction:column;gap:6px}
.dlock-switch{width:40px;height:22px;border-radius:11px;border:none;cursor:pointer;padding:2px;box-sizing:border-box;
  background:var(--dsw-alias-border-l2);transition:background .15s ease;flex:none}
.dlock-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary)}
.dlock-switch:disabled{opacity:.5;cursor:default}
.dlock-knob{width:18px;height:18px;border-radius:50%;background:var(--dsw-alias-bg-layer-1);display:block;
  transition:transform .15s ease}
.dlock-switch[aria-checked="true"] .dlock-knob{transform:translateX(18px)}
.dlock-chips{display:flex;flex-wrap:wrap;gap:8px}
.dlock-chip{font:inherit;font-size:12px;line-height:18px;padding:5px 10px;border-radius:999px;cursor:pointer;
  border:.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary)}
.dlock-chip[aria-pressed="true"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);
  background:var(--dsw-alias-bg-layer-2)}
.dlock-chip:disabled{opacity:.5;cursor:default}
.dlock-select{font:inherit;font-size:13px;line-height:20px;padding:6px 8px;border-radius:8px;
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);
  border:.5px solid var(--dsw-alias-border-l2)}
.dlock-footer{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dlock-muted{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);margin:0}
.dlock-action{font:inherit;font-size:12px;line-height:18px;padding:6px 10px;border-radius:7px;cursor:pointer;
  border:.5px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary)}
.dlock-action:hover{color:var(--dsw-alias-label-primary)}
.dlock-action .dlock-mark{width:18px;height:18px}
`

    /** Install the stylesheet once per page. */
    function installStyles() {
      if (typeof document === 'undefined') return () => {}
      if (document.querySelector(`style[data-dsh-lock="${STYLE_ID}"]`) !== null) return () => {}
      const tag = document.createElement('style')
      tag.dataset.dshLock = STYLE_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => {
        tag.remove()
      }
    }

    // ---- Shared controls -------------------------------------------------------

    /**
     * One on/off switch.
     * @param props - checked state, accessible label, change handler.
     * @returns the switch button.
     */
    function Switch({ checked, label, disabled, onChange }) {
      return h('button', {
        type: 'button',
        className: 'dlock-switch',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        disabled: disabled === true,
        onClick: () => onChange(!checked),
      }, h('span', { className: 'dlock-knob' }))
    }

    /** The lock glyph, drawn from the plugin icon. */
    function LockGlyph() {
      return h('svg', { className: 'dlock-mark', viewBox: '0 0 36 36', 'aria-hidden': true, focusable: 'false' },
        h('path', {
          d: 'M12 16.2v-4.4a6 6 0 0 1 12 0v4.4',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2.6,
          strokeLinecap: 'round',
        }),
        h('path', {
          fillRule: 'evenodd',
          fill: 'currentColor',
          d: 'M11.4 16.2h13.2a3.4 3.4 0 0 1 3.4 3.4v7a3.4 3.4 0 0 1-3.4 3.4H11.4A3.4 3.4 0 0 1 8 26.6v-7a3.4 3.4 0 0 1 3.4-3.4Zm6.6 4.6a2.6 2.6 0 0 0-1.5 4.72v2.08a1.4 1.4 0 0 0 2.8 0v-2.08A2.6 2.6 0 0 0 18 20.8Z',
        }))
    }

    // ---- Lock screen ----------------------------------------------------------

    /**
     * Cover the app until the password is accepted.
     * @param props - the `t` seat.
     * @returns the veil, or nothing when this browser is unlocked.
     */
    function LockVeil({ t }) {
      const snapshot = useLockSnapshot()
      const [password, setPassword] = useState('')
      const [busy, setBusy] = useState(false)
      const [failure, setFailure] = useState(undefined)
      const inputRef = useRef(null)
      const locked = snapshot.state?.locked === true

      useEffect(() => {
        if (!locked) return
        inputRef.current?.focus()
        // The dialog claims `aria-modal`, so the application behind it must be
        // taken out of both the tab order and the accessibility tree; otherwise
        // keyboard and screen-reader users can walk the locked app's chrome.
        const root = document.getElementById('root')
        const hadInert = root?.hasAttribute('inert') ?? false
        const hadHidden = root?.getAttribute('aria-hidden')
        root?.setAttribute('inert', '')
        root?.setAttribute('aria-hidden', 'true')
        return () => {
          if (!hadInert) root?.removeAttribute('inert')
          if (hadHidden === null || hadHidden === undefined) root?.removeAttribute('aria-hidden')
          else root?.setAttribute('aria-hidden', hadHidden)
        }
      }, [locked])

      // A failed read cannot be told apart from a locked app, and showing a
      // broken app with no explanation is worse than asking for a reload: while
      // the lock is armed every request fails anyway, so the honest answer is
      // that the lock state is unknown and the page needs a reload.
      if (snapshot.status === 'error') {
        return createPortal(h('div', { className: 'dlock-veil', role: 'alert' },
          h('div', { className: 'dlock-card' },
            h(LockGlyph, null),
            h('p', { className: 'dlock-body' }, t('unavailable')),
            h('button', {
              type: 'button',
              className: 'dlock-button block',
              onClick: () => { void store.refresh() },
            }, t('retry')))), document.body)
      }

      if (!locked) return null

      const submit = async event => {
        event.preventDefault()
        if (busy || password.length === 0) return
        setBusy(true)
        setFailure(undefined)
        const result = await request('/dsh-lock/unlock', { method: 'POST', body: { password } })
        setBusy(false)
        setPassword('')
        if (result.ok === true) {
          store.accept(result)
          onUnlock()
          return
        }
        setFailure(result)
      }

      const message = failure === undefined
        ? undefined
        : (failure.error === 'unavailable' ? t('unavailable') : refusalMessage(t, failure))

      return createPortal(h('div', {
        className: 'dlock-veil',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t('lockedTitle'),
      },
      h('form', { className: 'dlock-card', onSubmit: submit },
        h(LockGlyph, null),
        h('h1', { className: 'dlock-title' }, t('lockedTitle')),
        h('p', { className: 'dlock-body' }, t('lockedBody')),
        h('div', { className: 'dlock-field' },
          h('label', { className: 'dlock-label', htmlFor: 'dsh-lock-password' }, t('password')),
          h('input', {
            id: 'dsh-lock-password',
            ref: inputRef,
            className: 'dlock-input',
            type: 'password',
            autoComplete: 'current-password',
            value: password,
            disabled: busy,
            onChange: event => setPassword(event.target.value),
          })),
        message === undefined ? null : h('p', { className: 'dlock-error', role: 'alert' }, message),
        h('button', {
          type: 'submit',
          className: 'dlock-button block',
          disabled: busy || password.length === 0,
        }, busy ? t('unlocking') : t('unlock')))), document.body)
    }

    // ---- Sidebar lock action --------------------------------------------------

    /**
     * Lock the app from the sidebar foot.
     * @param props - the `t` seat and the wide-column flag.
     * @returns a compact lock button, or nothing when no password is set.
     */
    function LockAction({ t, wide }) {
      const snapshot = useLockSnapshot()
      if (snapshot.state?.lockEnabled !== true) return null
      return h('button', {
        type: 'button',
        className: 'dlock-action',
        title: t('lockNow'),
        'aria-label': t('lockNow'),
        onClick: async () => {
          const result = await request('/dsh-lock/lock', { method: 'POST', body: {} })
          if (result.ok === true) store.accept(result)
          else await store.refresh()
        },
      }, wide === false ? h(LockGlyph, null) : t('lockNow'))
    }

    // ---- Settings: password ---------------------------------------------------

    /**
     * The password form.
     * @param props - the `t` seat, the current state, and a shared busy setter.
     * @returns the password section.
     */
    function PasswordSection({ t, state, busy, setBusy }) {
      const [current, setCurrent] = useState('')
      const [next, setNext] = useState('')
      const [confirm, setConfirm] = useState('')
      const [error, setError] = useState(undefined)
      const [notice, setNotice] = useState(undefined)
      const hasPassword = state.hasPassword === true

      const submit = async event => {
        event.preventDefault()
        if (next !== confirm) {
          setError(t('passwordMismatch'))
          return
        }
        setBusy(true)
        setError(undefined)
        setNotice(undefined)
        const result = await request('/dsh-lock/password', {
          method: 'POST',
          body: { currentPassword: current, newPassword: next, lockEnabled: true },
        })
        setBusy(false)
        if (result.ok !== true) {
          setError(refusalMessage(t, result))
          return
        }
        setCurrent('')
        setNext('')
        setConfirm('')
        store.accept(result)
        onUnlock()
        setNotice(t('passwordSaved'))
      }

      const fields = []
      if (hasPassword) {
        fields.push(h('div', { className: 'dlock-field', key: 'current' },
          h('label', { className: 'dlock-label', htmlFor: 'dsh-lock-current' }, t('currentPassword')),
          h('input', {
            id: 'dsh-lock-current',
            className: 'dlock-input',
            type: 'password',
            autoComplete: 'current-password',
            value: current,
            disabled: busy,
            onChange: event => setCurrent(event.target.value),
          })))
      }
      fields.push(h('div', { className: 'dlock-field', key: 'next' },
        h('label', { className: 'dlock-label', htmlFor: 'dsh-lock-new' }, t('newPassword')),
        h('input', {
          id: 'dsh-lock-new',
          className: 'dlock-input',
          type: 'password',
          autoComplete: 'new-password',
          value: next,
          disabled: busy,
          onChange: event => setNext(event.target.value),
        })))
      fields.push(h('div', { className: 'dlock-field', key: 'confirm' },
        h('label', { className: 'dlock-label', htmlFor: 'dsh-lock-confirm' }, t('confirmPassword')),
        h('input', {
          id: 'dsh-lock-confirm',
          className: 'dlock-input',
          type: 'password',
          autoComplete: 'new-password',
          value: confirm,
          disabled: busy,
          onChange: event => setConfirm(event.target.value),
        })))

      return h('section', { className: 'dlock-group' },
        h('h2', { className: 'dlock-group-title' }, t('lockSection')),
        h('p', { className: 'dlock-muted' }, t('lockSectionBody')),
        h('form', { className: 'dlock-group', onSubmit: submit },
          fields,
          error === undefined ? null : h('p', { className: 'dlock-error', role: 'alert' }, error),
          notice === undefined ? null : h('p', { className: 'dlock-note', role: 'status' }, notice),
          h('div', { className: 'dlock-footer' },
            h('button', {
              type: 'submit',
              className: 'dlock-button',
              disabled: busy || next.length === 0,
            }, busy ? t('saving') : hasPassword ? t('changePassword') : t('savePassword')))))
    }

    // ---- Settings: idle timeout ----------------------------------------------

    /**
     * The idle re-lock preference.
     * @param props - the `t` seat, the current state, and a settings writer.
     * @returns the idle-timeout row.
     */
    function IdleTimeoutRow({ t, state, busy, save }) {
      return h('section', { className: 'dlock-group' },
        h('div', { className: 'dlock-row' },
          h('div', { className: 'dlock-field' },
            h('span', { className: 'dlock-label' }, t('idleTimeout')),
            h('p', { className: 'dlock-muted' }, t('idleTimeoutHint'))),
          h('div', { className: 'dlock-footer' },
            h('input', {
              className: 'dlock-input',
              type: 'number',
              min: 0,
              max: IDLE_TIMEOUT_MAX,
              step: 1,
              style: { width: '88px' },
              'aria-label': t('idleTimeout'),
              defaultValue: String(state.idleTimeoutMinutes),
              disabled: busy,
              onBlur: async event => {
                const value = Number(event.target.value)
                if (!Number.isFinite(value)) return
                const minutes = Math.min(IDLE_TIMEOUT_MAX, Math.max(0, Math.round(value)))
                event.target.value = String(minutes)
                if (minutes !== state.idleTimeoutMinutes) await save({ idleTimeoutMinutes: minutes })
              },
            }),
            h('span', { className: 'dlock-muted' }, t('idleTimeoutUnit')))))
    }

    // ---- Settings: effort policy ---------------------------------------------

    /**
     * Collect every effort any model advertises, keyed by id.
     *
     * A policy for all models has to offer the union: a level only a later model
     * supports must still be selectable for it.
     */
    function unionEfforts(groups) {
      const byId = new Map()
      for (const group of groups ?? []) {
        for (const model of group.models ?? []) {
          for (const effort of model.efforts ?? []) {
            if (!byId.has(effort.id)) byId.set(effort.id, effort)
          }
        }
      }
      return [...byId.values()]
    }

    /**
     * Resolve a level's display name from the offered levels.
     * @param offered - the levels the editor is showing.
     * @returns a function from effort id to display name.
     */
    function effortName(offered) {
      const names = new Map(offered.map(effort => [effort.id, effort.name ?? effort.id]))
      return id => names.get(id) ?? id
    }

    /**
     * The reasoning-effort policy editor.
     * @param props - the `t` seat, the state, the model catalog, and a writer.
     * @returns the effort section.
     */
    function EffortSection({ t, state, catalog, busy, save, reloadCatalog }) {
      const policy = state.effortPolicy
      const groups = catalog.groups ?? []
      const provider = groups.find(group => group.id === policy.provider) ?? groups[0]
      const model = provider?.models.find(row => row.id === policy.model) ?? provider?.models[0]

      // A policy for every model must offer every level any model advertises;
      // otherwise a level the first model happens not to support could never be
      // disabled, and "All models" would be a promise it cannot keep.
      const offered = policy.applyToAllModels ? unionEfforts(groups) : (model?.efforts ?? [])
      const nameOf = effortName(offered)

      const savePolicy = patch => save({ effortPolicy: { ...policy, ...patch } })

      const scopeSwitch = h('div', { className: 'dlock-row' },
        h('span', { className: 'dlock-label' }, t('effortEnabled')),
        h(Switch, {
          checked: policy.enabled,
          label: t('effortEnabled'),
          disabled: busy,
          onChange: enabled => { void savePolicy({ enabled }) },
        }))

      const body = []
      if (!policy.enabled) {
        body.push(h('p', { className: 'dlock-muted', key: 'hint' }, t('effortNoSelection')))
      } else if (catalog.status === 'error') {
        // A failed read is not an empty catalog; saying so would send the user
        // looking for a provider they already configured.
        body.push(h('div', { className: 'dlock-group', key: 'catalog-error' },
          h('p', { className: 'dlock-error', role: 'alert' }, t('effortCatalogFailed')),
          h('button', {
            type: 'button',
            className: 'dlock-button secondary',
            onClick: () => { reloadCatalog() },
          }, t('retry'))))
      } else if (groups.length === 0) {
        body.push(h('p', { className: 'dlock-muted', key: 'empty' }, t('effortNoModels')))
      } else {
        body.push(h('div', { className: 'dlock-row', key: 'scope' },
          h('span', { className: 'dlock-label' }, t('effortScopeAll')),
          h(Switch, {
            checked: policy.applyToAllModels,
            label: t('effortScopeAll'),
            disabled: busy,
            onChange: applyToAllModels => {
              void savePolicy({
                applyToAllModels,
                provider: applyToAllModels ? '' : (provider?.id ?? ''),
                model: applyToAllModels ? '' : (model?.id ?? ''),
              })
            },
          })))

        if (!policy.applyToAllModels) {
          body.push(h('div', { className: 'dlock-footer', key: 'picker' },
            h('select', {
              className: 'dlock-select',
              'aria-label': t('effortProvider'),
              value: provider?.id ?? '',
              disabled: busy,
              onChange: event => {
                const id = event.target.value
                const chosen = groups.find(group => group.id === id)
                void savePolicy({ provider: id, model: chosen?.models[0]?.id ?? '' })
              },
            }, groups.map(group => h('option', { key: group.id, value: group.id }, group.name))),
            h('select', {
              className: 'dlock-select',
              'aria-label': t('effortModel'),
              value: model?.id ?? '',
              disabled: busy,
              onChange: event => { void savePolicy({ model: event.target.value }) },
            }, (provider?.models ?? []).map(row => h('option', { key: row.id, value: row.id }, row.name)))))
        }

        if (offered.length === 0) {
          body.push(h('p', { className: 'dlock-muted', key: 'none' }, t('effortUnavailable')))
        } else {
          body.push(h('div', { className: 'dlock-group', key: 'chips' },
            h('span', { className: 'dlock-label' }, t('effortDisabled')),
            h('div', { className: 'dlock-chips' }, offered.map(effort =>
              h('button', {
                key: effort.id,
                type: 'button',
                className: 'dlock-chip',
                'aria-pressed': policy.disabled.includes(effort.id) ? 'true' : 'false',
                disabled: busy,
                onClick: () => {
                  const disabled = policy.disabled.includes(effort.id)
                    ? policy.disabled.filter(entry => entry !== effort.id)
                    : [...policy.disabled, effort.id]
                  void savePolicy({ disabled })
                },
              }, effort.name ?? effort.id)))))
        }

        if (policy.disabled.length > 0) {
          body.push(h('p', { className: 'dlock-note', role: 'status', key: 'active' },
            t('effortActiveLevels', { levels: policy.disabled.map(nameOf).join(', ') })))
        }
      }

      return h('section', { className: 'dlock-group' },
        h('h2', { className: 'dlock-group-title' }, t('effortSection')),
        h('p', { className: 'dlock-muted' }, t('effortSectionBody')),
        scopeSwitch,
        body)
    }

    // ---- Settings: remove password -------------------------------------------

    /**
     * Confirm removing the password.
     * @param props - the `t` seat and the closing handler.
     * @returns the confirmation block.
     */
    function RemoveSection({ t, busy, setBusy, onDone }) {
      const [current, setCurrent] = useState('')
      const [error, setError] = useState(undefined)

      const submit = async () => {
        setBusy(true)
        setError(undefined)
        const result = await request('/dsh-lock/reset', {
          method: 'POST',
          body: { currentPassword: current },
        })
        setBusy(false)
        if (result.ok !== true) {
          setError(refusalMessage(t, result))
          return
        }
        store.accept(result)
        onDone()
      }

      return h('section', { className: 'dlock-group' },
        h('h2', { className: 'dlock-group-title' }, t('removePassword')),
        h('p', { className: 'dlock-muted' }, t('removePasswordBody')),
        h('input', {
          className: 'dlock-input',
          type: 'password',
          autoComplete: 'current-password',
          placeholder: t('currentPassword'),
          'aria-label': t('currentPassword'),
          value: current,
          disabled: busy,
          onChange: event => setCurrent(event.target.value),
        }),
        error === undefined ? null : h('p', { className: 'dlock-error', role: 'alert' }, error),
        h('div', { className: 'dlock-footer' },
          h('button', {
            type: 'button',
            className: 'dlock-button danger',
            disabled: busy || current.length === 0,
            onClick: () => { void submit() },
          }, t('removeConfirm')),
          h('button', {
            type: 'button',
            className: 'dlock-button secondary',
            disabled: busy,
            onClick: onDone,
          }, t('cancel'))))
    }

    // ---- Settings page --------------------------------------------------------

    /**
     * The App lock settings page.
     * @param props - the `t` seat.
     * @returns the settings section content.
     */
    function LockSettings({ t }) {
      const snapshot = useLockSnapshot()
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(undefined)
      const [catalog, setCatalog] = useState({ status: 'loading', groups: [] })
      const [removeOpen, setRemoveOpen] = useState(false)
      const [catalogAttempt, setCatalogAttempt] = useState(0)

      useEffect(() => {
        let cancelled = false
        setCatalog({ status: 'loading', groups: [] })
        void request('/dsh-lock/models').then(result => {
          if (cancelled) return
          setCatalog({
            status: result.ok === true ? 'ready' : 'error',
            groups: result.ok === true ? (result.groups ?? []) : [],
          })
        })
        return () => {
          cancelled = true
        }
      }, [catalogAttempt])

      /** Ask for the model catalog again after a failed read. */
      const reloadCatalog = () => setCatalogAttempt(attempt => attempt + 1)

      if (snapshot.status === 'loading') return null
      if (snapshot.status === 'error') {
        return h('div', { className: 'dlock-page' },
          h('p', { className: 'dlock-error', role: 'alert' }, t('unavailable')))
      }

      const state = snapshot.state
      const save = async patch => {
        setBusy(true)
        setError(undefined)
        const result = await request('/dsh-lock/settings', { method: 'POST', body: patch })
        setBusy(false)
        if (result.ok === true) {
          store.accept(result)
          return true
        }
        setError(refusalMessage(t, result))
        return false
      }

      const sections = [
        h(PasswordSection, {
          key: 'password',
          t,
          state,
          busy,
          setBusy,
        }),
      ]
      if (state.hasPassword === true) {
        sections.push(h(IdleTimeoutRow, {
          key: 'idle',
          t,
          state,
          busy,
          save,
        }))
      }
      sections.push(h(EffortSection, {
        key: 'effort',
        t,
        state,
        catalog,
        busy,
        save,
        reloadCatalog,
      }))
      if (error !== undefined) {
        sections.push(h('p', { key: 'error', className: 'dlock-error', role: 'alert' }, error))
      }
      if (removeOpen) {
        sections.push(h(RemoveSection, {
          key: 'remove',
          t,
          busy,
          setBusy,
          onDone: () => setRemoveOpen(false),
        }))
      } else if (state.hasPassword === true) {
        sections.push(h('div', { key: 'remove-trigger', className: 'dlock-footer' },
          h('button', {
            type: 'button',
            className: 'dlock-button danger',
            disabled: busy,
            onClick: () => setRemoveOpen(true),
          }, t('removePassword'))))
      }

      return h('div', { className: 'dlock-page' }, sections)
    }

    // ---- Plugin ---------------------------------------------------------------

    return {
      inject: ['slots', 'locale', 'connection'],

      /**
       * Register the lock screen, the sidebar action, and the settings page.
       * @param ctx - browser plugin context.
       */
      apply(ctx) {
        ctx.effect(() => installStyles(), 'dsh-lock: stylesheet')
        ctx.effect(() => ctx.locale.register(LOCALE_NS, { en, zh }), 'dsh-lock: dictionaries')

        const translate = () => ctx.locale.bind(LOCALE_NS)

        // The lock covers the frame, above every column.
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-lock-veil',
          order: -1000,
          locale: LOCALE_NS,
        }, LockVeil))

        // A manual lock beside Settings.
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'dsh-lock-action',
          order: -10,
          label: () => translate()('lockNow'),
          locale: LOCALE_NS,
        }, LockAction))

        // The settings page that owns both features.
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-lock',
          order: 60,
          label: () => translate()('nav'),
          locale: LOCALE_NS,
        }, LockSettings))

        // Recover the page as soon as a grant exists, rather than waiting for
        // the connection's scheduled retry after the Host has been refusing.
        const connection = ctx.get?.('connection')
        onUnlock = () => {
          if (connection === undefined) return
          try {
            connection.reconnect()
          } catch {
            // A reconnect that cannot start is already covered by the loop's
            // own retry schedule, so a failure here needs no user-facing reply.
          }
        }

        // Learn the lock state before the first paint.
        void store.refresh()
      },
    }
  },
})
