    function createUpdateStore() {
      let update = null
      let refreshId = 0
      let snooze = readPrefs().updateSnooze
      const listeners = new Set()
      const notify = () => listeners.forEach(listener => listener())
      return {
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        snapshot() {
          return update && snooze?.version === update.latestVersion && snooze.until > Date.now() ? null : update
        },
        async refresh(signal) {
          const id = ++refreshId
          try {
            const result = await json('/update', { signal })
            if (signal.aborted || id !== refreshId) return
            update = result?.update || null
            notify()
          } catch {
            // Update checks are independent of the running projects.
          }
        },
        dismiss(version) {
          snooze = { version, until: Date.now() + UPDATE_SNOOZE_MS }
          writePrefs({ updateSnooze: snooze })
          notify()
        },
      }
    }

    function SidebarIcon({ updates }) {
      const update = useSyncExternalStore(updates.subscribe, updates.snapshot)
      return h('span', { className: 'f10-sidebar-icon', title: update ? `Epoint 运行有新版 v${update.latestVersion}` : undefined },
        h('span', { 'aria-hidden': true }, 'EP'),
        update ? h('span', { className: 'f10-sidebar-update-dot', 'aria-hidden': true }) : null)
    }

    function UpdateNotice({ updates, runtimeStore }) {
      const hasRunningProjects = usePartition(runtimeStore.hasRunningProjects)
      const update = useSyncExternalStore(updates.subscribe, updates.snapshot)
      if (!update) return null
      return h('div', { className: 'f10-notice f10-notice--info f10-update-notice' },
        h('div', { role: 'status' },
          h('strong', null, `有新版 v${update.latestVersion}`), `当前 v${update.currentVersion}`,
          hasRunningProjects ? h('div', null, '有工程正在运行，请先停止再更新。') : null),
        h('div', { className: 'f10-update-actions' },
          h('a', { className: 'f10-btn f10-btn--sm', href: update.releaseUrl, target: '_blank', rel: 'noopener noreferrer' },
            icon('external'), '查看更新与安装'),
          h('button', { type: 'button', className: 'f10-btn f10-btn--sm', onClick: () => updates.dismiss(update.latestVersion) }, '稍后')))
    }

    // 仅提供函数组件的精简宿主仍可直接渲染 Panel。
    const PanelErrorBoundary = React.Component ? class PanelErrorBoundary extends React.Component {
      state = { message: null }

      static getDerivedStateFromError(error) {
        const message = typeof error === 'string' ? error : error?.message
        return { message: typeof message === 'string' && message.trim() ? message.slice(0, 500) : '未知渲染错误' }
      }

      componentDidCatch(error, info) {
        console.error('Epoint 运行面板渲染失败', error, info?.componentStack)
      }

      render() {
        if (this.state.message === null) return h(Panel, this.props)
        return h('div', {
          className: 'f10-panel', role: 'alert', 'data-theme': prefersDarkTheme() ? 'dark' : 'light',
          style: { padding: '16px', gap: '12px', alignItems: 'flex-start', overflow: 'auto', overflowWrap: 'anywhere' },
        },
        h('strong', null, 'Epoint 运行面板加载失败'),
        h('div', null, this.state.message),
        h('button', {
          type: 'button', className: 'f10-btn', onClick: () => this.setState({ message: null }),
        }, '重新加载面板'))
      }
    } : Panel

    const plugin = {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.textContent = css
        document.head.appendChild(style)
        ctx.effect(() => () => {
          lastWorkspaceView = null
          style.remove()
        })

        const updates = createUpdateStore()
        ctx.effect(() => {
          const controller = new AbortController()
          const refresh = () => { void updates.refresh(controller.signal) }
          refresh()
          const timer = setInterval(refresh, UPDATE_POLL_MS)
          return () => {
            controller.abort()
            clearInterval(timer)
          }
        })

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'f10-runner', order: 45, label: () => 'Epoint 运行',
        }, () => h(SidebarIcon, { updates })))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'f10-runner',
        }, () => h(PanelErrorBoundary, { updates })))

        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view', id: 'f10-runner', order: 45, label: () => 'Epoint 运行',
        }, props => {
          const sessionId = props?.sessionId || props?.scope?.sessionId || ''
          return h(PanelErrorBoundary, { key: sessionId, sessionId, updates })
        }))
      },
    }
