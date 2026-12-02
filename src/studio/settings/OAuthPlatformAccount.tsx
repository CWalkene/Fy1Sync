import { useEffect, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { useRemembered } from '../../app/remembered'
import type { LoginStatus } from '../../../electron/login'
import { displayError } from '../../core/errorDetails'
import { subscribeLoginStateChanged } from '../../core/loginEvents'
import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { InlineConfirm } from '../InlineConfirm'
import { ReadError } from '../ReadError'
import { AccountAvatar, BrowserImportButton, ManualCookieImportButton } from '../login/BrowserLoginImport'
import { refreshLoginStatus } from '../login/status'

type OAuthPlatform = 'youtube' | 'twitch'

export function OAuthPlatformAccount({
  platform,
  title,
  description,
  children,
}: {
  platform: OAuthPlatform
  title: string
  description: string
  children?: React.ReactNode
}): React.ReactNode {
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  // Shown from the last read at once; the read on open only brings it up to date.
  const [status, setStatus] = useRemembered<LoginStatus | null>('login-status', null)
  const [checking, setChecking] = useState(() => status === null)
  const [loadError, setLoadError, loadErrorDetail] = useErrorState()
  const readRevision = useRef(0)
  const pending = useRef(false)
  const previousStatus = useRef(status)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError, errorDetail] = useErrorState()

  const refresh = async (): Promise<void> => {
    const started = ++readRevision.current
    if (mounted.current) { setChecking(true); setLoadError('') }
    let failed = false
    const next = await refreshLoginStatus((msg, detail) => {
      failed = true
      if (mounted.current && started === readRevision.current) setLoadError({ message: msg, detail })
    })
    if (!mounted.current || started !== readRevision.current) return
    if (next?.[platform]) { setStatus(next); setLoadError('') }
    else if (!failed) setLoadError('账号状态读取失败，请重试')
    setChecking(false)
  }

  useEffect(() => {
    if (status !== previousStatus.current) {
      previousStatus.current = status
      if (status?.[platform]) { setLoadError(''); setChecking(false) }
    }
  }, [platform, status, setLoadError])

  useEffect(() => {
    void refresh()
    let refreshQueued = false
    const scheduleRefresh = (): void => {
      if (pending.current || refreshQueued) return
      refreshQueued = true
      queueMicrotask(() => {
        refreshQueued = false
        if (!mounted.current || pending.current) return
        setError('')
        setMessage('')
        void refresh()
      })
    }
    return subscribeLoginStateChanged(({ platforms }) => {
      if (!platforms || platforms.includes(platform)) scheduleRefresh()
    })
  }, [platform])

  const act = async (logout: boolean): Promise<void> => {
    if (pending.current || busy) return
    pending.current = true
    setBusy(true)
    setError('')
    setMessage(logout ? '' : '请在弹出的浏览器窗口中登录，完成后关闭该窗口')
    try {
      const result = logout ? await apiClient.logout(platform) : await apiClient.login(platform)
      if (mounted.current) {
        if (result.ok || result.code === 'login-cancelled') {
          setMessage(result.ok ? (logout ? '已退出' : '已登录，重新载入画面后生效') : '已取消登录')
        } else {
          setMessage('')
          setError(result)
        }
      }
      await refresh()
    } catch (caught) {
      if (mounted.current) { setMessage(''); setError(displayError(caught, '账号操作失败，请重试')) }
    } finally {
      pending.current = false
      if (mounted.current) setBusy(false)
    }
  }

  const account = status?.[platform]
  const showExpiry = platform === 'youtube' ? Boolean(account?.loggedIn && account.expiresAt) : Boolean(account?.expiresAt)

  return (
    <section className="group" aria-label={title}>
      <h3>{title}</h3>
      <div className="row-split account-row-split">
        <span className="account-identity">
          {account?.nickname && <><AccountAvatar username={account.nickname} avatar={account.avatar} /><b>{account.nickname}</b></>}
          {loadError ? '登录状态读取失败' : status === null ? '正在检查登录状态' : account?.loggedIn ? '已登录' : '未登录'}
          {showExpiry && account?.expiresAt ? <span className="muted">，{new Date(account.expiresAt * 1000).toLocaleDateString('zh-CN')} 到期</span> : null}
        </span>
        <span className="row-end account-row-actions">
          <ManualCookieImportButton platform={platform} disabled={busy} />
          <BrowserImportButton platform={platform} disabled={busy} />
          {account?.cookieCount ? <InlineConfirm label="退出" confirmLabel="确认退出" disabled={busy} danger={false} onConfirm={() => act(true)} /> : null}
          <button type="button" className="btn-solid small" disabled={busy || checking || status === null} onClick={() => void act(false)}>
            {account?.loggedIn ? '重新登录' : '登录'}
          </button>
        </span>
      </div>
      <p className="muted">{description}</p>
      {message && <p className="muted" role="status">{message}</p>}
      {loadError && <ReadError error={loadError} detail={loadErrorDetail} onRetry={() => void refresh()} />}
      {error && <p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>}
      {children}
    </section>
  )
}
