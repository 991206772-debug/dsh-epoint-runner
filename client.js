window.__ModuleLoader__.load({
  id: '@local/dsh-f10-runner',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useRef, useState, useSyncExternalStore } = React
    const API = '/api/f10-runner'
    const PREFS_KEY = 'f10_runner_prefs_v1'
    const LOG_VIEWS = [['app', '应用日志'], ['gc', 'GC 日志'], ['all', '全部日志']]
    const UPDATE_POLL_MS = 15 * 60 * 1000
    const UPDATE_SNOOZE_MS = 24 * 60 * 60 * 1000
    const JVM_MEMORY_FIELDS = [
      { key: 'initialMb', id: 'heap-initial', flag: '-Xms', label: '启动时的堆（MB）', min: 2 },
      { key: 'maxMb', id: 'heap-max', flag: '-Xmx', label: '堆上限（MB）', min: 3 },
      { key: 'metaspaceMb', id: 'metaspace', flag: '-XX:MetaspaceSize=', label: '类加载回收阈值（MB）', min: 1 },
    ]
    let nextMonitorId = 0
    let lastWorkspaceView = null

    const states = {
      idle: '尚未启动',
      starting: '正在启动',
      'waiting-debugger': '等待调试器',
      running: '运行中',
      stopping: '正在停止',
      stopped: '已停止',
      failed: '失败',
    }

    const frameworkLabels = {
      f10: 'F10',
      f9: 'F9',
      frontend: '前端',
    }

    const ICONS = {
      play: 'M7 5.5 18.5 12 7 18.5z',
      debug: 'M8 6a4 4 0 0 1 8 0v1h-8V6zM6 9h12v4a6 6 0 0 1-12 0V9zM12 9v10M4 11h2M18 11h2M4 15h2.5M17.5 15H20M5 7l2 2M19 7l-2 2',
      restart: 'M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5',
      stop: 'M6.5 6.5h11v11h-11z',
      search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l4 4',
      copy: 'M9 9h10v10H9zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
      warning: 'M12 3 2 20h20L12 3zM12 9v5m0 2.8v.3',
      workflow: 'M3 4h6v6H3zM15 14h6v6h-6zM9 7h5a4 4 0 0 1 4 4v3M3 17h7M7 14l3 3-3 3',
      layout: 'M3 4h7v6H3zM14 4h7v6h-7zM3 14h7v6H3zM14 14h7v6h-7z',
      link: 'M9 12h6M7 8H6a4 4 0 0 0 0 8h1M17 8h1a4 4 0 0 1 0 8h-1',
      external: 'M14 5h5v5M10 14 19 5M19 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5',
      refresh: 'M4 12a8 8 0 0 1 14.9-4M20 4v5h-5M20 12a8 8 0 0 1-14.9 4M4 20v-5h5',
      trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
      db: 'M12 4c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3zM4 7v5c0 1.7 3.6 3 8 3s8-1.3 8-3V7M4 12v5c0 1.7 3.6 3 8 3s8-1.3 8-3v-5',
      eye: 'M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
      save: 'M5 4h11l3 3v13H5zM8 4v5h7V4M8 20v-6h8v6',
      web: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3.6 9h16.8M3.6 15h16.8M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18',
      bolt: 'M13 2 4 14h7l-1 8 9-12h-7z',
      download: 'M12 4v11M7.5 11.5 12 16l4.5-4.5M5 20h14',
      folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
      chevron: 'm9 6 6 6-6 6',
      plus: 'M12 5v14M5 12h14',
      close: 'M6 6l12 12M18 6 6 18',
      back: 'M15 18l-6-6 6-6',
      pause: 'M8 5v14M16 5v14',
      stepOver: 'M5 14a7 7 0 0 1 13-3M15 7l4 4-4 1M4 18h16',
      stepInto: 'M12 4v11M8 11l4 4 4-4M5 19h14',
      stepOut: 'M12 15V4M8 8l4-4 4 4M5 19h14',
      fold: 'M7 4l5 5 5-5M7 20l5-5 5 5',
      unfold: 'M7 9l5-5 5 5M7 15l5 5 5-5',
      panelLeft: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM9 4v16',
      pkg: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3zM12 12l8-4.5M12 12v9M12 12L4 7.5',
      settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z',
    }

    const css = [
      '.f10-panel{--f10-ink:var(--dsw-alias-label-primary,#1f2329);--f10-faint:var(--dsw-alias-label-secondary,#646a73);--f10-muted:var(--dsw-alias-label-tertiary,var(--f10-faint));--f10-surface:var(--dsw-alias-bg-layer-1,#ffffff);--f10-raised:var(--dsw-alias-bg-layer-2,#f5f7fa);--f10-hover-bg:var(--dsw-alias-interactive-bg-hover,color-mix(in srgb,var(--f10-ink) 6%,transparent));--f10-line:var(--dsw-alias-border-l1,color-mix(in srgb,var(--f10-ink) 12%,transparent));--f10-line-strong:var(--dsw-alias-border-l2,color-mix(in srgb,var(--f10-ink) 22%,transparent));--f10-accent:#0e8388;--f10-accent-hover:#0a6c70;--f10-accent-ink:#ffffff;--f10-accent-soft:color-mix(in srgb,var(--f10-accent) 11%,transparent);--f10-ok:var(--dsw-alias-state-success-primary,#15804d);--f10-ok-hover:color-mix(in srgb,var(--f10-ok) 88%,#000000);--f10-ok-ink:#ffffff;--f10-warn:var(--dsw-alias-state-warning-primary,var(--dsw-alias-state-warn-primary,#b25e09));--f10-bad:var(--dsw-alias-state-error-primary,var(--dsw-alias-state-danger-primary,#c93b3b));--f10-info:var(--dsw-alias-state-business-primary,#1e5ec8);--f10-code-bg:color-mix(in srgb,var(--f10-raised) 55%,var(--f10-surface));--f10-code-ink:var(--f10-ink);--f10-code-line:var(--f10-line);--f10-code-gutter-bg:color-mix(in srgb,var(--f10-raised) 88%,var(--f10-surface));--f10-code-gutter-hover:color-mix(in srgb,var(--f10-ink) 7%,var(--f10-code-bg));--f10-code-gutter-paused:color-mix(in srgb,var(--f10-warn) 22%,var(--f10-code-bg));--f10-code-gutter-ink:var(--f10-muted);--f10-log-err:color-mix(in srgb,var(--f10-bad) 85%,var(--f10-ink));--f10-log-wrn:color-mix(in srgb,var(--f10-warn) 82%,var(--f10-ink));--f10-log-acc:var(--f10-accent);--f10-j-kw:#7c3aed;--f10-j-ann:#9a6700;--f10-j-str:#116329;--f10-j-com:#6e7781;--f10-j-num:#bc4c00;--f10-scroll-thumb:color-mix(in srgb,var(--f10-ink) 20%,transparent);--f10-scroll-thumb-hover:color-mix(in srgb,var(--f10-ink) 32%,transparent);--f10-backdrop:rgba(15,23,42,.34);--f10-shadow:0 8px 24px rgba(15,23,42,.12);--f10-shadow-lg:0 16px 40px rgba(15,23,42,.18);color-scheme:light;position:relative;display:flex;flex-direction:column;box-sizing:border-box;width:100%;height:100%;min-height:0;overflow:hidden;color:var(--f10-ink);background:var(--f10-surface);font:13px/1.45 "Segoe UI","Microsoft YaHei",sans-serif}',
      '.f10-panel[data-theme=dark]{--f10-ink:var(--dsw-alias-label-primary,#e6edf3);--f10-faint:var(--dsw-alias-label-secondary,#919dab);--f10-muted:var(--dsw-alias-label-tertiary,#6e7b88);--f10-surface:var(--dsw-alias-bg-layer-1,#161b22);--f10-raised:var(--dsw-alias-bg-layer-2,#1f252e);--f10-hover-bg:var(--dsw-alias-interactive-bg-hover,color-mix(in srgb,var(--f10-ink) 6%,transparent));--f10-line:var(--dsw-alias-border-l1,color-mix(in srgb,var(--f10-ink) 12%,transparent));--f10-line-strong:var(--dsw-alias-border-l2,color-mix(in srgb,var(--f10-ink) 22%,transparent));--f10-accent:#37b6bb;--f10-accent-hover:#4acace;--f10-accent-ink:#06282b;--f10-ok:var(--dsw-alias-state-success-primary,#48c68f);--f10-ok-hover:color-mix(in srgb,var(--f10-ok) 85%,#ffffff);--f10-ok-ink:#06281b;--f10-warn:var(--dsw-alias-state-warning-primary,var(--dsw-alias-state-warn-primary,#e2ac57));--f10-bad:var(--dsw-alias-state-error-primary,var(--dsw-alias-state-danger-primary,#ef7070));--f10-info:var(--dsw-alias-state-business-primary,#7cb7ff);--f10-code-bg:color-mix(in srgb,#000000 28%,var(--f10-surface));--f10-code-ink:color-mix(in srgb,var(--f10-ink) 92%,#c9d8e4);--f10-code-line:var(--f10-line);--f10-code-gutter-bg:color-mix(in srgb,#000000 28%,var(--f10-surface));--f10-code-gutter-hover:color-mix(in srgb,var(--f10-ink) 7%,var(--f10-code-bg));--f10-code-gutter-paused:color-mix(in srgb,var(--f10-warn) 22%,var(--f10-code-bg));--f10-code-gutter-ink:var(--f10-muted);--f10-log-err:#ff9e96;--f10-log-wrn:#f4cc86;--f10-log-acc:#7fd2d6;--f10-j-kw:#c792ea;--f10-j-ann:#e2ac57;--f10-j-str:#8bd696;--f10-j-com:#738d9b;--f10-j-num:#f78c6c;--f10-scroll-thumb:color-mix(in srgb,var(--f10-ink) 22%,transparent);--f10-scroll-thumb-hover:color-mix(in srgb,var(--f10-ink) 36%,transparent);--f10-backdrop:rgba(0,0,0,.56);--f10-shadow:0 8px 24px rgba(0,0,0,.38);--f10-shadow-lg:0 14px 38px rgba(0,0,0,.48);color-scheme:dark}',
      '.f10-panel *{box-sizing:border-box}',
      '.f10-panel :is(input,textarea)::placeholder{color:var(--f10-muted);opacity:.9}',
      '.f10-panel select option{background:var(--f10-surface);color:var(--f10-ink)}',
      '.f10-panel :is(button,a,select,input,textarea):focus-visible{outline:2px solid var(--f10-accent);outline-offset:1px}',
      '.f10-panel svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;flex:none}',
      '.f10-shell{display:grid;grid-template-columns:312px minmax(0,1fr);flex:1 1 auto;min-height:0;overflow:hidden}',
      '.f10-shell--single{grid-template-columns:minmax(0,1fr)}',
      '.f10-sidebar{display:flex;flex-direction:column;min-height:0;border-right:1px solid var(--f10-line);background:var(--f10-raised)}',
      '.f10-side-head{padding:10px 10px 9px;border-bottom:1px solid var(--f10-line);display:flex;flex-direction:column;gap:7px;flex:0 0 auto}',
      '.f10-side-title-row{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}',
      '.f10-brand{display:flex;align-items:center;gap:7px;min-width:0}',
      '.f10-mark{flex:none;width:24px;height:24px;border-radius:6px;display:grid;place-items:center;background:linear-gradient(135deg,#0d6f74,#28a6ab);color:#fff;font:700 10px Consolas,monospace}',
      '.f10-side-title{font-size:13.5px;font-weight:700;white-space:nowrap}',
      '.f10-side-tools{display:flex;align-items:center;gap:5px;flex-wrap:wrap;width:100%}',
      '.f10-side-tools-right{margin-left:auto;display:inline-flex;align-items:center;gap:4px}',
      ".f10-badge{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border-radius:999px;font:600 11px Consolas,\"Microsoft YaHei\",sans-serif;border:1px solid var(--f10-line);background:var(--f10-surface);color:var(--f10-faint);white-space:nowrap;flex:none}",
      '.f10-badge--ok{border-color:color-mix(in srgb,var(--f10-ok) 38%,transparent);background:color-mix(in srgb,var(--f10-ok) 11%,transparent);color:var(--f10-ok)}',
      '.f10-badge--warn{border-color:color-mix(in srgb,var(--f10-warn) 40%,transparent);background:color-mix(in srgb,var(--f10-warn) 11%,transparent);color:var(--f10-warn)}',
      '.f10-badge--accent{border-color:color-mix(in srgb,var(--f10-accent) 42%,transparent);background:var(--f10-accent-soft);color:var(--f10-accent)}',
      '.f10-badge--f9{border-color:color-mix(in srgb,var(--f10-info) 38%,transparent);background:color-mix(in srgb,var(--f10-info) 11%,transparent);color:var(--f10-info)}',
      '.f10-badge--f10{border-color:color-mix(in srgb,var(--f10-accent) 42%,transparent);background:var(--f10-accent-soft);color:var(--f10-accent)}',
      '.f10-badge--fe{border-color:color-mix(in srgb,var(--f10-ok) 38%,transparent);background:color-mix(in srgb,var(--f10-ok) 11%,transparent);color:var(--f10-ok)}',
      '.f10-pills{display:flex;gap:6px}',
      '.f10-pill{flex:1 1 0;min-height:27px;padding:2px 8px;border-radius:6px;border:1px solid var(--f10-line);background:var(--f10-surface);color:var(--f10-faint);font:inherit;font-size:11.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:5px;transition:border-color .15s,background .15s,color .15s}',
      '.f10-pill[aria-pressed=true]{border-color:var(--f10-accent);background:var(--f10-accent-soft);color:var(--f10-ink)}',
      '.f10-panel :is(select,input[type=text],input[type=password],input[type=number],input[type=search]){min-height:29px;width:100%;border:1px solid var(--f10-line);border-radius:6px;background:var(--f10-surface);color:var(--f10-ink);padding:4px 8px;font:inherit;font-size:12px}',
      '.f10-panel select{cursor:pointer}',
      '.f10-panel :is(select,input,textarea):disabled{cursor:default;opacity:.55}',
      '.f10-search{position:relative;width:100%}',
      '.f10-search svg{position:absolute;left:9px;top:50%;transform:translateY(-50%);width:13px;height:13px;stroke:var(--f10-faint);pointer-events:none}',
      '.f10-panel .f10-search input{padding-left:28px}',
      '.f10-list{flex:1 1 auto;min-height:0;overflow:auto;padding:6px;display:flex;flex-direction:column;gap:5px}',
      '.f10-folder-box{border:1px solid var(--f10-line);border-radius:7px;background:var(--f10-surface);overflow:hidden;flex:none;transition:border-color .15s,background .15s}',
      '.f10-folder-box:hover{border-color:color-mix(in srgb,var(--f10-accent) 42%,var(--f10-line))}',
      '.f10-folder-box[data-selected=true]{border-color:var(--f10-accent);background:color-mix(in srgb,var(--f10-accent) 6%,var(--f10-surface))}',
      '.f10-folder-head{display:flex;align-items:center;justify-content:space-between;gap:4px;padding:5px 6px;background:color-mix(in srgb,var(--f10-ink) 2.5%,transparent)}',
      '.f10-folder-caret{border:0;background:transparent;color:var(--f10-faint);width:20px;height:20px;padding:0;border-radius:4px;display:grid;place-items:center;cursor:pointer;flex:none}',
      '.f10-folder-caret:hover{background:var(--f10-hover-bg);color:var(--f10-ink)}',
      '.f10-folder-caret svg{transition:transform .15s}',
      '.f10-folder-caret[data-open=true] svg{transform:rotate(90deg)}',
      '.f10-folder-main{border:0;background:transparent;color:inherit;font:inherit;display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto;text-align:left;cursor:pointer;padding:2px 3px;border-radius:4px}',
      '.f10-folder-main svg{color:var(--f10-accent);opacity:.9}',
      '.f10-folder-main:hover{color:var(--f10-accent)}',
      '.f10-folder-name{font-size:12.5px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.f10-folder-count{font-size:11px;color:var(--f10-faint);white-space:nowrap;flex:none}',
      '.f10-folder-actions{display:flex;align-items:center;gap:3px;flex:none}',
      '.f10-folder-apps{margin:3px 5px 5px 15px;padding-left:10px;border-left:1px solid var(--f10-line-strong);display:flex;flex-direction:column;gap:2px}',
      '.f10-app-branch{position:relative;min-width:0}',
      '.f10-app-branch>.f10-folder-caret{position:absolute;left:-20px;top:5px;background:var(--f10-surface)}',
      '.f10-app-branch>.f10-folder-caret:hover{color:var(--f10-accent)}',
      '.f10-modules{list-style:none;margin:0 0 4px 10px;padding:0 0 0 9px;border-left:1px solid var(--f10-line-strong)}',
      '.f10-modules li{display:flex;align-items:center;gap:5px;padding:3px 0;font-size:12px;color:var(--f10-faint);overflow-wrap:anywhere;user-select:text}',
      '.f10-modules svg{flex:none;width:13px;height:13px}',
      '.f10-item{border:0;border-radius:5px;background:transparent;padding:5px 7px;cursor:pointer;display:flex;flex-direction:column;gap:2px;transition:background .15s,box-shadow .15s;text-align:left;width:100%;color:inherit;font:inherit;flex:none}',
      '.f10-item:hover{background:var(--f10-hover-bg)}',
      '.f10-item[data-selected=true]{background:color-mix(in srgb,var(--f10-accent) 13%,var(--f10-surface));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--f10-accent) 45%,transparent)}',
      '.f10-item-top{display:flex;align-items:center;justify-content:space-between;gap:5px}',
      '.f10-item-title{display:flex;align-items:center;gap:5px;min-width:0;flex:1 1 auto}',
      '.f10-item-name{font-size:12.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.f10-item-right{display:inline-flex;align-items:center;gap:4px;flex:none}',
      '.f10-item-port{font:11px Consolas,monospace;color:var(--f10-faint)}',
      '.f10-item-sub{display:flex;align-items:center;gap:6px;padding-left:12px;font-size:11px;color:var(--f10-faint);min-width:0}',
      '.f10-item-state{flex:none;font-weight:600}',
      '.f10-item-state--bad{color:var(--f10-bad)}',
      '.f10-item-state--warn{color:var(--f10-warn)}',
      '.f10-item-state--accent{color:var(--f10-accent)}',
      '.f10-item-subpath{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.f10-dot{width:7px;height:7px;border-radius:50%;background:var(--f10-muted);flex:none}',
      '.f10-dot[data-state=running]{background:var(--f10-ok)}',
      '.f10-dot[data-state=failed]{background:var(--f10-bad)}',
      '.f10-dot:is([data-state=starting],[data-state=waiting-debugger],[data-state=stopping]){background:var(--f10-warn)}',
      '.f10-mini-btn{min-height:21px;padding:1px 6px;border-radius:5px;border:1px solid var(--f10-line);background:var(--f10-surface);color:var(--f10-ink);font:inherit;font-size:11px;font-weight:600;cursor:pointer;flex:none;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;transition:background .15s,border-color .15s}',
      '.f10-mini-btn--start{border-color:color-mix(in srgb,var(--f10-accent) 45%,transparent);background:color-mix(in srgb,var(--f10-accent) 9%,var(--f10-surface));color:var(--f10-accent)}',
      '.f10-mini-btn--start:hover:not(:disabled){background:color-mix(in srgb,var(--f10-accent) 16%,var(--f10-surface));border-color:var(--f10-accent)}',
      '.f10-mini-btn--stop{border-color:color-mix(in srgb,var(--f10-bad) 45%,transparent);background:color-mix(in srgb,var(--f10-bad) 9%,var(--f10-surface));color:var(--f10-bad)}',
      '.f10-mini-btn--stop:hover:not(:disabled){background:color-mix(in srgb,var(--f10-bad) 16%,var(--f10-surface));border-color:var(--f10-bad)}',
      '.f10-mini-btn--visit{border-color:color-mix(in srgb,var(--f10-ok) 48%,transparent);background:color-mix(in srgb,var(--f10-ok) 13%,var(--f10-surface));color:var(--f10-ok)}',
      '.f10-mini-btn--visit:hover{background:color-mix(in srgb,var(--f10-ok) 20%,var(--f10-surface));border-color:var(--f10-ok)}',
      '.f10-mini-btn--ghost{border-color:transparent;background:transparent;color:var(--f10-faint);padding:1px 4px}',
      '.f10-mini-btn--ghost:hover{color:var(--f10-ink);background:var(--f10-hover-bg)}',
      '.f10-folder-del{width:22px;height:22px;padding:0;margin-left:2px;border-radius:5px;border:1px solid transparent;background:transparent;color:var(--f10-faint);opacity:.55;display:inline-grid;place-items:center;cursor:pointer;flex:none;transition:opacity .15s,color .15s,background .15s,border-color .15s}',
      '.f10-folder-del svg{width:13px;height:13px}',
      '.f10-folder-head:hover .f10-folder-del,.f10-folder-head:focus-within .f10-folder-del{opacity:.88}',
      '.f10-folder-del:hover:not(:disabled){opacity:1;color:var(--f10-bad);border-color:color-mix(in srgb,var(--f10-bad) 40%,transparent);background:color-mix(in srgb,var(--f10-bad) 12%,transparent)}',
      '.f10-folder-del:disabled{opacity:.28;cursor:not-allowed}',
      '.f10-hover-x{opacity:.36;pointer-events:auto;transition:opacity .12s,color .12s,background .12s}',
      '.f10-hover-x svg{width:12px;height:12px}',
      '.f10-item:hover .f10-hover-x,.f10-item:focus-within .f10-hover-x{opacity:.82}',
      '.f10-hover-x:hover:not(:disabled){opacity:1;color:var(--f10-bad);background:color-mix(in srgb,var(--f10-bad) 14%,transparent)}',
      '.f10-hover-x:disabled{opacity:.24;cursor:not-allowed}',
      '.f10-side-undo{flex:0 0 auto;border-top:1px solid color-mix(in srgb,var(--f10-accent) 40%,transparent);background:color-mix(in srgb,var(--f10-accent) 10%,var(--f10-surface));padding:7px 9px;display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px}',
      '.f10-side-undo-text{min-width:0;flex:1 1 auto}',
      '.f10-side-undo-title{font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--f10-ink)}',
      '.f10-side-undo-sub{font-size:11px;color:var(--f10-faint)}',
      '.f10-mini-btn:disabled{opacity:.42;cursor:default}',
      '.f10-main{display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden;background:var(--f10-surface)}',
      '.f10-head{padding:12px 16px;border-bottom:1px solid var(--f10-line);background:var(--f10-surface);display:flex;flex-direction:column;gap:8px;flex:0 0 auto}',
      '.f10-head-row{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.f10-head-info{min-width:0;flex:1 1 240px}',
      '.f10-head-title{display:flex;align-items:center;gap:7px;flex-wrap:wrap}',
      '.f10-head-title h2{margin:0;font-size:15.5px;font-weight:700;letter-spacing:-.01em}',
      '.f10-path{margin-top:2px;font:11.5px/1.35 Consolas,"Microsoft YaHei",monospace;color:var(--f10-faint);overflow-wrap:anywhere}',
      '.f10-status{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;border:1px solid var(--f10-line);background:var(--f10-raised);font-size:11.5px;font-weight:600;white-space:nowrap;color:var(--f10-ink)}',
      '.f10-head-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.f10-btn{min-height:29px;border:1px solid var(--f10-line);border-radius:6px;background:var(--f10-surface);color:var(--f10-ink);padding:4px 10px;font:inherit;font-size:12px;font-weight:600;display:inline-flex;align-items:center;justify-content:center;gap:5px;cursor:pointer;text-decoration:none;transition:background .15s,border-color .15s}',
      '.f10-btn:hover:not(:disabled){border-color:var(--f10-accent);background:var(--f10-accent-soft)}',
      '.f10-btn:disabled{opacity:.42;cursor:default}',
      '.f10-btn--primary{background:var(--f10-accent);border-color:var(--f10-accent);color:var(--f10-accent-ink)}',
      '.f10-btn--primary:hover:not(:disabled){background:var(--f10-accent-hover);border-color:var(--f10-accent-hover);color:var(--f10-accent-ink)}',
      '.f10-btn--success{background:var(--f10-ok);border-color:var(--f10-ok);color:var(--f10-ok-ink)}',
      '.f10-btn--success:hover:not(:disabled){background:var(--f10-ok-hover);border-color:var(--f10-ok-hover);color:var(--f10-ok-ink)}',
      '.f10-btn--danger{color:var(--f10-bad)}',
      '.f10-btn--danger:hover:not(:disabled){border-color:var(--f10-bad);background:color-mix(in srgb,var(--f10-bad) 12%,transparent)}',
      '.f10-btn--sm{min-height:25px;padding:2px 8px;font-size:11.5px}',
      '.f10-maven-actions{position:relative}',
      '.f10-maven-actions>.f10-btn[aria-expanded=true]{border-color:var(--f10-accent);background:var(--f10-accent-soft)}',
      '.f10-maven-menu{position:absolute;inset:calc(100% + 4px) 0 auto auto;z-index:12;min-width:280px;max-width:min(340px,calc(100vw - 24px));padding:6px;border:1px solid var(--f10-line-strong);border-radius:8px;background:var(--f10-raised);box-shadow:var(--f10-shadow-lg);display:flex;flex-direction:column;gap:4px}',
      '.f10-maven-menu--left{inset:calc(100% + 4px) auto auto 0}',
      '.f10-maven-sep{height:1px;background:var(--f10-line);margin:2px 2px}',
      '.f10-maven-menu button{width:100%;padding:8px 10px;text-align:left;border:1px solid var(--f10-line);border-radius:6px;background:var(--f10-surface);color:var(--f10-ink);font:inherit;display:flex;align-items:center;gap:9px;cursor:pointer;transition:border-color .15s,background .15s}',
      '.f10-maven-menu button:not([aria-disabled=true]):hover,.f10-maven-menu button:not([aria-disabled=true]):focus-visible{border-color:var(--f10-accent);background:color-mix(in srgb,var(--f10-accent) 14%,var(--f10-surface))}',
      '.f10-maven-menu button:not([aria-disabled=true]):hover .f10-maven-item-icon,.f10-maven-menu button:not([aria-disabled=true]):focus-visible .f10-maven-item-icon{color:var(--f10-accent);border-color:color-mix(in srgb,var(--f10-accent) 42%,transparent);background:var(--f10-accent-soft)}',
      '.f10-maven-menu button:not([aria-disabled=true]):hover .f10-maven-item-arrow,.f10-maven-menu button:not([aria-disabled=true]):focus-visible .f10-maven-item-arrow{color:var(--f10-accent)}',
      '.f10-maven-menu button[aria-disabled=true]{opacity:.62;cursor:not-allowed;color:var(--f10-faint)}',
      '.f10-maven-item-icon{width:28px;height:28px;border-radius:6px;border:1px solid var(--f10-line);background:var(--f10-raised);color:var(--f10-faint);display:grid;place-items:center;flex:none;transition:color .15s,border-color .15s,background .15s}',
      '.f10-maven-item-body{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}',
      '.f10-maven-item-title{font-size:12.5px;font-weight:700;color:var(--f10-ink);line-height:1.3}',
      '.f10-maven-menu button[aria-disabled=true] .f10-maven-item-title{color:var(--f10-faint)}',
      '.f10-maven-item-desc{font-size:11px;color:var(--f10-faint);line-height:1.35;white-space:normal}',
      '.f10-maven-item-arrow{font-size:16px;line-height:1;color:var(--f10-faint);flex:none;font-weight:600;transition:color .15s}',
      '.f10-maven-item-badge{flex:none;padding:2px 6px;border-radius:4px;border:1px solid var(--f10-line);background:var(--f10-raised);color:var(--f10-faint);font-size:10.5px;font-weight:600;white-space:nowrap}',
      '.f10-maven-targets{margin:0;padding-inline-start:20px;display:flex;flex-direction:column;gap:6px;overflow-wrap:anywhere}',
      '.f10-maven-target-action{color:var(--f10-faint);font-size:12px}',
      '.f10-maven-cmd{font:11px Consolas,monospace;color:var(--f10-faint);background:var(--f10-raised);border:1px solid var(--f10-line);border-radius:4px;padding:1px 5px}',
      '.f10-subbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px}',
      '.f10-inline-field{display:inline-flex;align-items:center;gap:6px}',
      '.f10-inline-field label{font-size:11.5px;color:var(--f10-faint);white-space:nowrap}',
      '.f10-inline-field select{width:auto;min-width:130px;min-height:27px;padding:2px 7px}',
      '.f10-chips{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.f10-chip{display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:6px;border:1px solid var(--f10-line);background:var(--f10-raised);font:11.5px Consolas,"Microsoft YaHei",monospace;color:var(--f10-ink);max-width:100%;overflow-wrap:anywhere}',
      '.f10-link{color:var(--f10-accent);text-decoration:none;display:inline-flex;align-items:center;gap:4px}',
      '.f10-link:hover{text-decoration:underline}',
      '.f10-notice{padding:7px 10px;border-radius:6px;border:1px solid color-mix(in srgb,var(--f10-warn) 38%,transparent);background:color-mix(in srgb,var(--f10-warn) 10%,var(--f10-surface));color:color-mix(in srgb,var(--f10-warn) 68%,var(--f10-ink));font-size:12px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;overflow-wrap:anywhere}',
      '.f10-notice--info{border-color:color-mix(in srgb,var(--f10-accent) 32%,transparent);background:color-mix(in srgb,var(--f10-accent) 8%,var(--f10-surface));color:var(--f10-faint)}',
      '.f10-update-notice{flex:none;margin:8px 12px 0}',
      '.f10-update-notice strong{color:var(--f10-ink);margin-right:8px}',
      '.f10-update-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.f10-sidebar-icon{position:relative;display:inline-flex;font:600 10px Consolas,monospace}',
      '.f10-sidebar-update-dot{position:absolute;top:-3px;right:-5px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-error-primary,#d94a4a)}',
      '.f10-notice--error{border-color:color-mix(in srgb,var(--f10-bad) 42%,transparent);background:color-mix(in srgb,var(--f10-bad) 10%,var(--f10-surface));color:var(--f10-log-err)}',
      '.f10-notice--ok{border-color:color-mix(in srgb,var(--f10-ok) 40%,transparent);background:color-mix(in srgb,var(--f10-ok) 10%,var(--f10-surface));color:color-mix(in srgb,var(--f10-ok) 75%,var(--f10-ink))}',
      '.f10-tabs{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 16px;border-bottom:1px solid var(--f10-line);background:var(--f10-raised);flex:0 0 auto}',
      '.f10-tab-list{display:flex;gap:4px}',
      '.f10-tab{position:relative;padding:9px 12px;border:0;background:transparent;color:var(--f10-faint);font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:6px;transition:color .15s}',
      '.f10-tab:hover{color:var(--f10-ink)}',
      '.f10-tab[aria-selected=true]{color:var(--f10-ink)}',
      '.f10-tab[aria-selected=true]::after{content:"";position:absolute;left:8px;right:8px;bottom:0;height:2px;background:var(--f10-accent);border-radius:2px}',
      '.f10-dirty-dot{width:6px;height:6px;border-radius:50%;background:var(--f10-warn)}',
      '.f10-body{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;padding:12px 16px;overflow:hidden}',
      '.f10-body--scroll{overflow:auto;gap:12px}',
      '.f10-log-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;flex:0 0 auto}',
      '.f10-log-tools .f10-pills{gap:2px;padding:2px;border-radius:7px;background:var(--f10-raised);border:1px solid var(--f10-line)}',
      '.f10-log-tools .f10-pill{flex:none;min-height:24px;white-space:nowrap;background:transparent;border-color:transparent}',
      '.f10-log-tools .f10-pill:hover{color:var(--f10-ink);background:var(--f10-hover-bg)}',
      '.f10-log-tools .f10-pill[aria-pressed=true]{border-color:var(--f10-accent);background:var(--f10-accent-soft)}',
      '.f10-log-search{flex:1 1 150px;min-width:120px}',
      '.f10-toggle{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--f10-faint);white-space:nowrap;cursor:pointer}',
      '.f10-toggle input{accent-color:var(--f10-accent);width:13px;height:13px;margin:0}',
      '.f10-count{font:11.5px Consolas,monospace;color:var(--f10-faint);margin-left:auto}',
      '.f10-console{flex:1 1 auto;min-height:180px;overflow:auto;border:1px solid var(--f10-code-line);border-radius:8px;background:var(--f10-code-bg);color:var(--f10-code-ink);padding:10px 12px;font:12px/1.6 "Cascadia Code",Consolas,"Microsoft YaHei",monospace;white-space:pre-wrap;overflow-wrap:anywhere}',
      '.f10-console::-webkit-scrollbar,.f10-list::-webkit-scrollbar,.f10-body--scroll::-webkit-scrollbar,.f10-events-list::-webkit-scrollbar{width:8px;height:8px}',
      '.f10-console::-webkit-scrollbar-thumb,.f10-list::-webkit-scrollbar-thumb,.f10-body--scroll::-webkit-scrollbar-thumb,.f10-events-list::-webkit-scrollbar-thumb{background:var(--f10-scroll-thumb);border-radius:4px}',
      '.f10-console::-webkit-scrollbar-thumb:hover,.f10-list::-webkit-scrollbar-thumb:hover,.f10-body--scroll::-webkit-scrollbar-thumb:hover,.f10-events-list::-webkit-scrollbar-thumb:hover{background:var(--f10-scroll-thumb-hover)}',
      '.f10-log-line{padding:1px 0}',
      '.f10-log-error{color:var(--f10-log-err)}',
      '.f10-log-warn{color:var(--f10-log-wrn)}',
      '.f10-log-accent{color:var(--f10-log-acc)}',
      '.f10-empty{color:var(--f10-muted);font-style:italic}',
      '.f10-cfg-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:9px 12px;border:1px solid var(--f10-line);border-radius:8px;background:var(--f10-raised);flex:0 0 auto}',
      '.f10-cfg-card{border:1px solid var(--f10-line);border-radius:8px;background:var(--f10-raised);padding:12px;display:flex;flex-direction:column;gap:10px}',
      '.f10-cfg-card--warn{border-color:color-mix(in srgb,var(--f10-warn) 55%,transparent)}',
      '.f10-cfg-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.f10-cfg-title{font-size:12.5px;font-weight:700;display:inline-flex;align-items:center;gap:6px}',
      '.f10-cfg-sub{font:11.5px Consolas,monospace;color:var(--f10-faint)}',
      '.f10-deps{font-size:12px;min-width:0;overflow-wrap:anywhere;--wire:var(--f10-accent);--flow-bg:color-mix(in srgb,var(--f10-surface) 28%,var(--f10-raised));--flow-node:var(--f10-surface);--flow-blue:#4078e0;--flow-violet:#8258cc}',
      '.f10-panel[data-theme=dark] .f10-deps{--wire:#44c9c4;--flow-bg:color-mix(in srgb,var(--f10-surface) 86%,#000);--flow-node:color-mix(in srgb,var(--f10-surface) 45%,var(--f10-raised));--flow-blue:#81afff;--flow-violet:#b4a0ff}',
      '.f10-deps small{font-size:11.5px;color:var(--f10-faint)}',
      '.f10-deps .f10-cfg-title{gap:9px;font-size:14px}.f10-deps .f10-cfg-title>svg{width:17px;height:17px}.f10-deps .f10-cfg-title small{font-weight:400}',
      '.f10-deps-tools,.f10-flow-foot{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}.f10-deps-tools .f10-btn:not(.f10-btn--primary){border-color:transparent;background:none;color:var(--f10-faint);font-weight:500}.f10-deps-tools .f10-btn:not(.f10-btn--primary):hover{background:var(--f10-hover-bg);color:var(--f10-ink)}',
      '.f10-flow-scroll{position:relative;border:1px solid var(--f10-line);border-radius:12px;overflow:auto;max-height:clamp(310px,50vh,570px);background:var(--flow-bg);scrollbar-width:thin;overflow-anchor:none}',
      '.f10-flow{position:relative;user-select:none;isolation:isolate}',
      '.f10-panel .f10-flow-lines{position:absolute;inset:0;width:100%;height:100%;overflow:visible;stroke:var(--wire);stroke-width:1.8}',
      '.f10-flow-edge{cursor:pointer;outline:none}.f10-flow-edge[data-kind=hint]{stroke-dasharray:4 6}.f10-flow-edge[data-kind=loose]{stroke:var(--f10-faint)}',
      '.f10-flow-edge[data-bypass=true]{stroke:var(--f10-faint);stroke-width:1.35}.f10-flow-edge:is(:hover,:focus-visible){stroke:var(--f10-bad);stroke-width:3}.f10-flow-edge[data-kind=hint]:is(:hover,:focus-visible){stroke:var(--wire)}.f10-flow-edge :first-child{stroke:transparent;stroke-width:16;stroke-dasharray:none;pointer-events:stroke}',
      '.f10-flow-node{position:absolute;display:flex;align-items:center;flex-direction:column;justify-content:center;gap:7px;padding:10px 12px;border:1px solid var(--f10-line-strong);border-radius:15px;box-shadow:0 3px 8px #10172c09,0 1px 2px #10172c06;background:var(--flow-node);color:var(--f10-ink);cursor:grab;touch-action:none;outline:none;transition:border-color .15s,box-shadow .15s}',
      '.f10-flow-node[data-target=true]{border-color:color-mix(in srgb,var(--wire) 64%,transparent)}',
      '.f10-flow-node:is(:focus-visible,:hover,[data-selected=true],[data-drop=true]){border-color:var(--wire);box-shadow:0 0 0 3px var(--f10-accent-soft),0 4px 12px #0001;z-index:1}.f10-panel[data-theme=dark] .f10-flow-node[data-selected=true]{border-color:var(--f10-ink);box-shadow:0 0 0 4px #0003,0 6px 15px #0002}',
      '.f10-flow-node[data-drag=true]{cursor:grabbing;box-shadow:var(--f10-shadow);z-index:2}',
      '.f10-flow-name{font-weight:600;font-size:14px;letter-spacing:-.2px;line-height:17px;text-align:center;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;max-width:100%}',
      '.f10-flow-number{position:absolute;left:13px;top:11px;color:var(--f10-faint);font:12px Consolas,monospace;letter-spacing:.6px}.f10-flow-goal{position:absolute;top:10px;right:12px;font-size:11px;color:var(--wire);font-weight:500}',
      '.f10-panel .f10-flow-symbol{width:33px;height:33px;stroke-width:1.75;color:var(--flow-blue)}.f10-flow-symbol[data-role=middle]{color:var(--flow-violet)}.f10-flow-symbol[data-role=target]{color:var(--wire)}',
      '.f10-flow-meta{display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--f10-faint)}.f10-flow-meta code,.f10-flow-option code{font:12px Consolas,monospace;color:var(--f10-faint)}.f10-flow-meta code{border-left:1px solid var(--f10-line-strong);padding-left:9px;margin-left:3px}',
      '.f10-flow-state{width:6px;height:6px;border-radius:50%;background:var(--f10-muted)}.f10-flow-state[data-status=running]{background:var(--f10-ok)}.f10-flow-state[data-status=failed]{background:var(--f10-bad)}.f10-flow-state[data-status=starting]{background:var(--f10-warn)}',
      '.f10-panel .f10-flow-pin{position:absolute;top:50%;transform:translateY(-50%);display:grid;place-items:center;border:0;padding:0;background:none;width:24px;height:28px;touch-action:none;cursor:crosshair}',
      '.f10-flow-pin[data-pin=in]{left:-13px}.f10-flow-pin[data-pin=out]{right:-13px}.f10-flow-pin::before{content:"";width:7px;height:7px;border-radius:50%;border:1.75px solid var(--wire);background:var(--flow-node)}',
      '.f10-flow-pin[data-pin=out]::before,.f10-flow-pin:is(:hover,[aria-pressed=true])::before{background:var(--wire)}.f10-flow-pin:is(:hover,[aria-pressed=true])::before{box-shadow:0 0 0 5px var(--f10-accent-soft)}',
      '.f10-flow-tray{position:absolute;left:18px;right:18px;display:flex;align-items:center;gap:10px;color:var(--f10-faint);font-weight:500;pointer-events:none}.f10-flow-tray:before,.f10-flow-tray:after{content:"";height:1px;background:var(--f10-line);flex:1}',
      '.f10-flow-option{flex-direction:row;justify-content:flex-start;gap:7px;border-radius:8px;background:transparent;box-shadow:none;border-color:var(--f10-line);padding:0 12px;cursor:crosshair}.f10-flow-option .f10-flow-name{font-size:12px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}.f10-flow-option code{margin-left:auto}.f10-flow-option svg{color:var(--f10-faint)}.f10-flow-option .f10-flow-pin:before{width:6px;height:6px;border-color:var(--f10-faint);background:var(--flow-bg)}',
      '.f10-flow[data-vertical=true] .f10-flow-node:not(.f10-flow-option){display:grid;grid-template-columns:auto 1fr;gap:4px 13px;padding:10px 17px}.f10-flow[data-vertical=true] .f10-flow-symbol{grid-row:1/3}.f10-flow[data-vertical=true] .f10-flow-name{text-align:left}.f10-flow[data-vertical=true] .f10-flow-number,.f10-flow[data-vertical=true] .f10-flow-goal{display:none}',
      '.f10-flow[data-vertical=true] .f10-flow-node:not(.f10-flow-option) .f10-flow-pin{left:50%;transform:translate(-50%,-50%)}.f10-flow[data-vertical=true] .f10-flow-node:not(.f10-flow-option) [data-pin=in]{top:-1px}.f10-flow[data-vertical=true] .f10-flow-node:not(.f10-flow-option) [data-pin=out]{top:calc(100% + 1px)}',
      '.f10-flow-foot{justify-content:space-between}.f10-flow-foot small{display:flex;align-items:center;gap:6px}.f10-flow-tip{display:flex;flex-wrap:wrap;align-items:center;gap:6px;color:var(--f10-faint);font-size:11.5px}.f10-flow-tip svg{color:var(--f10-warn)}.f10-deps .f10-flow-tools{display:flex;flex-wrap:wrap;gap:8px 22px;border-top:1px solid var(--f10-line);padding-top:10px}.f10-flow-tools details{min-width:0}.f10-flow-tools details[open]{width:100%}.f10-flow-tools strong{font-size:12px;font-weight:500;color:var(--f10-faint)}',
      '.f10-deps details .f10-deps-list,.f10-deps details input[type=search]{margin-top:8px}',
      '.f10-deps-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(238px,100%),1fr));gap:6px;max-height:202px;overflow:auto;padding:2px}',
      '.f10-deps-item{display:flex;align-items:center;min-width:0;gap:9px;padding:8px 10px;background:var(--f10-surface);border:1px solid var(--f10-line);border-radius:6px;cursor:pointer}',
      '.f10-deps-item:hover{border-color:var(--f10-line-strong);background:var(--f10-hover-bg)}',
      '.f10-deps-item[data-checked=true]{border-color:var(--f10-accent);background:color-mix(in srgb,var(--f10-accent) 6%,var(--f10-surface))}',
      '.f10-deps-item input{accent-color:var(--f10-accent);margin:0;flex:none;width:14px;height:14px}',
      '.f10-deps-app{display:grid;min-width:0;flex:1;gap:2px}.f10-deps-app>*{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.f10-deps-port{font:12px Consolas,monospace;color:var(--f10-faint)}',
      '.f10-deps summary{color:var(--f10-faint);cursor:pointer;width:fit-content}',
      '.f10-deps summary:hover,.f10-deps details[open] summary{color:var(--f10-ink)}.f10-deps summary:focus-visible{outline:2px solid var(--f10-accent);outline-offset:2px}',
      '.f10-deps .f10-form-grid{margin-top:10px;grid-template-columns:repeat(auto-fit,minmax(min(200px,100%),1fr))}',
      '.f10-form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px}',
      '.f10-field{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.f10-field--full{grid-column:1 / -1}',
      '.f10-field-label{font-size:11.5px;color:var(--f10-faint);display:flex;align-items:center;justify-content:space-between;gap:6px}',
      '.f10-input-group{display:flex;gap:6px;align-items:center}',
      '.f10-input-group input{flex:1 1 auto;min-width:0}',
      '.f10-editor{flex:1 1 auto;min-height:260px;width:100%;resize:none;border:1px solid var(--f10-code-line);border-radius:8px;background:var(--f10-code-bg);color:var(--f10-code-ink);padding:12px;font:12px/1.6 "Cascadia Code",Consolas,"Microsoft YaHei",monospace;tab-size:4}',
      '.f10-empty-panel{margin:auto;max-width:480px;border:1px solid var(--f10-line);border-radius:10px;background:var(--f10-raised);padding:18px;display:flex;flex-direction:column;gap:10px}',
      '.f10-ov-card{border:1px solid var(--f10-line);border-radius:8px;background:var(--f10-raised);padding:11px 13px;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;transition:border-color .15s}',
      '.f10-ov-card:hover{border-color:color-mix(in srgb,var(--f10-accent) 48%,transparent)}',
      '.f10-ov-info{min-width:0;flex:1 1 260px;display:flex;flex-direction:column;gap:6px}',
      '.f10-ov-title{display:flex;align-items:center;gap:7px;flex-wrap:wrap}',
      '.f10-ov-name{border:0;background:transparent;color:var(--f10-ink);font:inherit;font-size:13.5px;font-weight:700;padding:0;cursor:pointer;text-align:left}',
      '.f10-ov-name:hover{color:var(--f10-accent);text-decoration:underline}',
      '.f10-ov-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;flex:none}',
      '.f10-events-card{border:1px solid var(--f10-line);border-radius:8px;background:var(--f10-raised);overflow:hidden}',
      '.f10-events-head{padding:8px 12px;border-bottom:1px solid var(--f10-line);display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.f10-events-list{max-height:220px;overflow:auto;padding:8px 12px;display:flex;flex-direction:column;gap:5px;font:12px Consolas,"Microsoft YaHei",monospace}',
      '.f10-event-row{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:3px 0;border-bottom:1px solid var(--f10-line)}',
      '.f10-event-row:last-child{border-bottom:0}',
      '.f10-toast{position:absolute;bottom:14px;right:16px;z-index:30;max-width:420px;border:1px solid var(--f10-accent);border-radius:8px;background:var(--f10-surface);box-shadow:var(--f10-shadow);padding:10px 12px;display:flex;flex-direction:column;gap:7px;font-size:12px}',
      '.f10-modal-backdrop{position:absolute;inset:0;z-index:40;background:var(--f10-backdrop);backdrop-filter:blur(2px);display:flex;align-items:center;justify-content:center;padding:16px}',
      '.f10-modal{width:100%;max-width:560px;max-height:85vh;display:flex;flex-direction:column;border:1px solid var(--f10-line);border-radius:10px;background:var(--f10-surface);box-shadow:var(--f10-shadow-lg);overflow:hidden}',
      '.f10-modal--wide{max-width:740px}',
      '.f10-monitor-dialog{box-sizing:border-box;width:calc(100% - 32px);padding:0;color:inherit}',
      '.f10-monitor-dialog:not([open]){display:none}',
      '.f10-monitor-dialog::backdrop{background:var(--f10-backdrop);backdrop-filter:blur(2px)}',
      '.f10-env-hint{font:11px/1.4 Consolas,"Microsoft YaHei",monospace;color:var(--f10-faint);overflow-wrap:anywhere}',
      '.f10-env-hint--warn{color:var(--f10-warn)}',
      '.f10-env-hint--err{color:var(--f10-bad)}',
      '.f10-env-field--warn input,.f10-env-field--focus input{border-color:var(--f10-warn);box-shadow:0 0 0 1px color-mix(in srgb,var(--f10-warn) 35%,transparent)}',
      '.f10-env-alert{border:1px solid color-mix(in srgb,var(--f10-warn) 45%,transparent);border-radius:8px;background:color-mix(in srgb,var(--f10-warn) 9%,var(--f10-surface));padding:10px 12px;display:flex;flex-direction:column;gap:7px}',
      '.f10-env-alert-title{font-size:12.5px;font-weight:700;color:var(--f10-warn);display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.f10-env-alert-row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;padding:4px 8px;border-radius:6px;border:1px solid var(--f10-line);background:var(--f10-surface)}',
      '.f10-env-scan{border:1px solid color-mix(in srgb,var(--f10-accent) 42%,transparent);border-radius:8px;background:color-mix(in srgb,var(--f10-accent) 7%,var(--f10-surface));padding:10px 12px;display:flex;flex-direction:column;gap:7px}',
      '.f10-env-scan-title{font-size:12.5px;font-weight:700;color:var(--f10-ink);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.f10-modal-head{padding:11px 14px;border-bottom:1px solid var(--f10-line);display:flex;align-items:center;justify-content:space-between;gap:8px;flex:0 0 auto}',
      '.f10-modal-head h3{margin:0;font-size:14px;font-weight:700}',
      '.f10-modal-body{padding:14px;overflow:auto;display:flex;flex-direction:column;gap:12px;flex:1 1 auto;min-height:0}',
      '.f10-modal-foot{padding:10px 14px;border-top:1px solid var(--f10-line);display:flex;align-items:center;justify-content:flex-end;gap:8px;flex:0 0 auto}',
      '.f10-clean-list{border:1px solid var(--f10-line);border-radius:8px;overflow:hidden}',
      '.f10-side-subhead{padding:9px 10px 8px;border-bottom:1px solid var(--f10-line);display:flex;flex-direction:column;gap:7px;flex:0 0 auto;background:color-mix(in srgb,var(--f10-ink) 2.5%,transparent)}',
      '.f10-side-subback{display:flex;align-items:center;justify-content:space-between;gap:6px}',
      '.f10-dbg-topbar{padding:7px 12px;border-bottom:1px solid var(--f10-line);background:var(--f10-raised);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;flex:0 0 auto}',
      '.f10-dbg-topbar-left{display:flex;align-items:center;gap:7px;min-width:0;flex:1 1 220px;flex-wrap:wrap}',
      '.f10-dbg-topbar-title{font-size:13.5px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.f10-dbg-wrap{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:6px;padding:8px 10px;overflow:hidden;background:var(--f10-surface)}',
      '.f10-dbg-editor{flex:1 1 auto;min-height:160px;display:flex;flex-direction:column;min-width:0;border:1px solid var(--f10-line);border-radius:8px;background:var(--f10-raised);overflow:hidden}',
      '.f10-dbg-pane{display:flex;flex-direction:column;min-width:0;min-height:0;border:1px solid var(--f10-line);border-radius:8px;background:var(--f10-raised);overflow:hidden}',
      '.f10-dbg-pane-head{padding:6px 10px;border-bottom:1px solid var(--f10-line);display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;font-weight:700;flex:0 0 auto;background:color-mix(in srgb,var(--f10-ink) 2.5%,transparent)}',
      '.f10-dbg-head-left{display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto}',
      '.f10-dbg-crumb{display:flex;align-items:center;gap:5px;min-width:0;overflow:hidden;font-weight:600;color:var(--f10-faint);font-size:12px}',
      '.f10-dbg-crumb strong{color:var(--f10-ink);font-weight:700;white-space:nowrap}',
      '.f10-dbg-crumb span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.f10-dbg-find{display:flex;align-items:center;gap:4px;flex:none}',
      '.f10-dbg-find input{min-height:24px;height:24px;width:165px;padding:2px 7px;font-size:11.5px}',
      '.f10-dbg-tree{flex:1 1 auto;min-height:0;overflow:auto;padding:5px;display:flex;flex-direction:column;gap:1px;background:var(--f10-surface)}',
      '.f10-dbg-tree-row{border:0;border-radius:5px;background:transparent;color:var(--f10-ink);font:inherit;font-size:12px;padding:3.5px 6px;text-align:left;cursor:pointer;display:flex;align-items:center;gap:5px;width:100%;min-width:0;flex:none}',
      '.f10-dbg-tree-row:hover{background:var(--f10-hover-bg)}',
      '.f10-dbg-tree-row[data-selected=true]{background:color-mix(in srgb,var(--f10-accent) 14%,var(--f10-surface));color:var(--f10-ink);font-weight:600;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--f10-accent) 45%,transparent)}',
      '.f10-dbg-tree-row[data-empty=true]{opacity:.52}',
      '.f10-dbg-tree-caret{transition:transform .12s;color:var(--f10-faint)}',
      '.f10-dbg-tree-caret[data-open=true]{transform:rotate(90deg)}',
      '.f10-dbg-tree-group{margin-left:10px;padding-left:8px;border-left:1px solid var(--f10-line-strong);display:flex;flex-direction:column;gap:1px}',
      '.f10-dbg-tree-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1 1 auto}',
      '.f10-dbg-tree-sub{font:10.5px Consolas,monospace;color:var(--f10-faint);max-width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:none}',
      '.f10-dbg-tree-cnt{font:10.5px Consolas,monospace;color:var(--f10-faint);flex:none}',
      '.f10-dbg-tree-c{width:14px;height:14px;border-radius:50%;display:inline-grid;place-items:center;font:700 9.5px Consolas,monospace;background:color-mix(in srgb,var(--f10-info) 15%,transparent);color:var(--f10-info);border:1px solid color-mix(in srgb,var(--f10-info) 35%,transparent);flex:none}',
      '.f10-dbg-tree-bp{width:6px;height:6px;border-radius:50%;background:var(--f10-bad);flex:none}',
      '.f10-dbg-code{flex:1 1 auto;min-height:0;overflow:auto;background:var(--f10-code-bg);color:var(--f10-code-ink);font:12.5px/1.6 "Cascadia Code",Consolas,"Microsoft YaHei",monospace;padding:6px 0}',
      '.f10-dbg-line{display:flex;align-items:stretch;min-height:20px;padding:0 12px 0 0;cursor:default;border-left:3px solid transparent;min-width:max-content}',
      '.f10-dbg-line:hover{background:color-mix(in srgb,var(--f10-accent) 8%,transparent)}',
      '.f10-dbg-line--bp{background:color-mix(in srgb,var(--f10-bad) 11%,transparent)}',
      '.f10-dbg-line--paused{background:color-mix(in srgb,var(--f10-warn) 18%,transparent);border-left-color:var(--f10-warn)}',
      '.f10-dbg-line--find{background:color-mix(in srgb,var(--f10-accent) 13%,transparent)}',
      '.f10-dbg-gutter{width:54px;flex:none;display:inline-flex;align-items:center;justify-content:flex-end;gap:5px;padding-right:8px;color:var(--f10-code-gutter-ink);user-select:none;cursor:pointer;border-right:1px solid var(--f10-code-line);position:sticky;left:0;background:var(--f10-code-gutter-bg)}',
      '.f10-dbg-gutter:hover{background:var(--f10-code-gutter-hover)}',
      '.f10-dbg-line--paused .f10-dbg-gutter{background:var(--f10-code-gutter-paused);color:var(--f10-log-wrn);font-weight:700}',
      '.f10-dbg-bp-dot{width:8px;height:8px;border-radius:50%;background:transparent;flex:none;transition:background .12s}',
      '.f10-dbg-gutter:hover .f10-dbg-bp-dot{background:color-mix(in srgb,var(--f10-bad) 45%,transparent)}',
      '.f10-dbg-line--bp .f10-dbg-bp-dot{background:var(--f10-bad);box-shadow:0 0 0 2px color-mix(in srgb,var(--f10-bad) 25%,transparent)}',
      '.f10-dbg-src{flex:0 0 auto;padding-left:12px;white-space:pre;overflow-wrap:normal;user-select:text;cursor:text}',
      '.f10-dbg-code--paused .f10-j-id:hover{background:color-mix(in srgb,var(--f10-accent) 22%,transparent);border-radius:3px}',
      '.f10-dbg-inline{margin-left:18px;font-size:11.5px;font-style:italic;color:var(--f10-log-acc);opacity:.82;user-select:none;cursor:pointer;white-space:nowrap}',
      '.f10-dbg-inline:hover{opacity:1;text-decoration:underline}',
      '.f10-dbg-pop{position:fixed;z-index:60;width:min(420px,calc(100vw - 24px));max-height:300px;display:flex;flex-direction:column;border:1px solid var(--f10-line-strong);border-radius:8px;background:var(--f10-surface);box-shadow:var(--f10-shadow-lg);overflow:hidden;font:12px/1.45 Consolas,"Microsoft YaHei",monospace}',
      '.f10-dbg-pop-head{padding:6px 10px;border-bottom:1px solid var(--f10-line);background:var(--f10-raised);display:flex;align-items:center;justify-content:space-between;gap:8px;flex:none}',
      '.f10-dbg-pop-body{padding:7px 10px;overflow:auto;display:flex;flex-direction:column;gap:4px;min-height:0}',
      '.f10-dbg-pop-val{color:var(--f10-log-acc);word-break:break-all;white-space:pre-wrap}',
      '.f10-dbg-pop-field{border:0;background:transparent;color:var(--f10-ink);font:inherit;width:100%;text-align:left;padding:3px 5px;border-radius:4px;display:flex;align-items:flex-start;justify-content:space-between;gap:8px;cursor:default}',
      '.f10-dbg-pop-field--link{cursor:pointer}',
      '.f10-dbg-pop-field--link:hover{background:var(--f10-accent-soft)}',
      '.f10-j-kw{color:var(--f10-j-kw);font-weight:600}',
      '.f10-j-ann{color:var(--f10-j-ann)}',
      '.f10-j-str{color:var(--f10-j-str)}',
      '.f10-j-com{color:var(--f10-j-com);font-style:italic}',
      '.f10-j-num{color:var(--f10-j-num)}',
      '.f10-dbg-mark{background:color-mix(in srgb,var(--f10-warn) 34%,transparent);color:var(--f10-ink);border-radius:2px;padding:0 1px}',
      '.f10-dbg-bottom{flex:0 0 220px;min-height:0;border:1px solid var(--f10-line);border-radius:8px;background:var(--f10-raised);display:flex;flex-direction:column;overflow:hidden}',
      '.f10-dbg-bottom--collapsed{flex:0 0 auto}',
      '.f10-dbg-toolhead{padding:5px 8px;border-bottom:1px solid var(--f10-line);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;background:color-mix(in srgb,var(--f10-ink) 2.5%,transparent);flex:0 0 auto}',
      '.f10-dbg-bottom--collapsed .f10-dbg-toolhead{border-bottom:0}',
      '.f10-dbg-actions{display:flex;align-items:center;gap:5px;flex-wrap:wrap}',
      '.f10-dbg-subtabs{display:inline-flex;align-items:center;gap:3px;padding:2px;border-radius:6px;background:var(--f10-surface);border:1px solid var(--f10-line)}',
      '.f10-dbg-subtab{border:0;border-radius:4px;background:transparent;color:var(--f10-faint);font:inherit;font-size:11.5px;font-weight:600;padding:2px 8px;cursor:pointer;display:inline-flex;align-items:center;gap:5px;white-space:nowrap}',
      '.f10-dbg-subtab[aria-selected=true]{background:var(--f10-accent-soft);color:var(--f10-ink)}',
      '.f10-dbg-bottom-body{flex:1 1 auto;min-height:0;overflow:hidden;display:flex;flex-direction:column;background:var(--f10-surface)}',
      '.f10-dbg-split{flex:1 1 auto;min-height:0;display:grid;grid-template-columns:minmax(220px,38%) minmax(0,1fr);overflow:hidden}',
      '.f10-dbg-col{display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden}',
      '.f10-dbg-col:first-child{border-right:1px solid var(--f10-line)}',
      '.f10-dbg-col-head{padding:5px 9px;border-bottom:1px solid var(--f10-line);font-size:11.5px;font-weight:700;color:var(--f10-faint);display:flex;align-items:center;justify-content:space-between;gap:8px;flex:0 0 auto;background:var(--f10-raised)}',
      '.f10-dbg-col-head span{white-space:nowrap}',
      '.f10-dbg-scroll{flex:1 1 auto;min-height:0;overflow:auto;padding:6px 8px;display:flex;flex-direction:column;gap:4px;font:11.5px/1.45 Consolas,"Microsoft YaHei",monospace}',
      '.f10-dbg-scroll--code{background:var(--f10-code-bg);color:var(--f10-code-ink);white-space:pre-wrap}',
      '.f10-dbg-eval-res{padding:4px 6px;border-radius:4px;background:var(--f10-accent-soft);border:1px solid color-mix(in srgb,var(--f10-accent) 35%,transparent);color:var(--f10-log-acc);word-break:break-all}',
      '.f10-dbg-row-btn{border:0;background:transparent;color:var(--f10-ink);font:inherit;text-align:left;padding:3px 6px;border-radius:4px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:6px;width:100%}',
      '.f10-dbg-row-btn:hover,.f10-dbg-row-btn[data-active=true]{background:var(--f10-accent-soft)}',
      '.f10-dbg-row-btn[data-active=true]{font-weight:700;color:var(--f10-accent)}',
      '.f10-dbg-kv{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:2px 0;border-bottom:1px solid var(--f10-line);overflow-wrap:anywhere}',
      '.f10-dbg-kv:last-child{border-bottom:0}',
      '.f10-dbg-kv-btn{border:0;background:transparent;color:inherit;font:inherit;width:100%;padding:2px 0;display:flex;align-items:flex-start;justify-content:space-between;gap:8px;cursor:pointer;text-align:left}',
      '.f10-dbg-kv-btn:hover{color:var(--f10-accent)}',
      '.f10-dbg-kv-children{margin:2px 0 4px 12px;padding-left:8px;border-left:1px solid var(--f10-line-strong);display:flex;flex-direction:column;gap:2px}',
      '.f10-dbg-k{color:var(--f10-log-acc);font-weight:600;flex:none}',
      '.f10-dbg-v{color:var(--f10-ink);text-align:right;word-break:break-all}',
      '.f10-dbg-tree::-webkit-scrollbar,.f10-dbg-code::-webkit-scrollbar,.f10-dbg-scroll::-webkit-scrollbar{width:7px;height:7px}',
      '.f10-dbg-tree::-webkit-scrollbar-thumb,.f10-dbg-code::-webkit-scrollbar-thumb,.f10-dbg-scroll::-webkit-scrollbar-thumb{background:var(--f10-scroll-thumb);border-radius:4px}',
      '.f10-dbg-tree::-webkit-scrollbar-thumb:hover,.f10-dbg-code::-webkit-scrollbar-thumb:hover,.f10-dbg-scroll::-webkit-scrollbar-thumb:hover{background:var(--f10-scroll-thumb-hover)}',
      '@media (max-width:860px){.f10-dbg-split{grid-template-columns:1fr}.f10-dbg-col:first-child{border-right:0;border-bottom:1px solid var(--f10-line)}.f10-dbg-bottom{flex:0 0 260px}}',
      '.f10-clean-row{padding:8px 10px;border-bottom:1px solid var(--f10-line);display:flex;align-items:center;justify-content:space-between;gap:10px;background:var(--f10-surface)}',
      '.f10-clean-row:last-child{border-bottom:0}',
      '.f10-mobile-bar{display:none;padding:8px 12px;border-bottom:1px solid var(--f10-line);background:var(--f10-raised);align-items:center;justify-content:space-between;gap:8px;flex:0 0 auto}',
      '.f10-sr-only:where(:not(:focus-within,:active)){position:absolute!important;clip-path:inset(50%)!important;overflow:hidden!important;width:1px!important;height:1px!important;margin:-1px!important;padding:0!important;border:0!important;white-space:nowrap!important}',
      '.f10-tabular{font-variant-numeric:tabular-nums}',
      '.f10-scroller{scrollbar-gutter:stable;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--f10-scroll-thumb) transparent}',
      '@supports not (scrollbar-color:auto){.f10-scroller{scrollbar-width:auto}.f10-scroller::-webkit-scrollbar{width:7px;height:7px}.f10-scroller::-webkit-scrollbar-thumb{background:var(--f10-scroll-thumb);border-radius:4px}}',
      '.f10-mon{border-top:1px solid var(--f10-line);background:var(--f10-surface);padding:6px 8px;display:flex;align-items:center;justify-content:space-between;gap:6px;flex:0 0 auto}',
      '.f10-mon-res{display:inline-flex;align-items:center;gap:4px;min-width:0;font:11px Consolas,monospace}',
      '.f10-mon-pill{padding:2px 6px;border-radius:5px;border:1px solid var(--f10-line);background:var(--f10-raised);color:var(--f10-ink);white-space:nowrap}',
      '.f10-mon-pill--warn{border-color:color-mix(in srgb,var(--f10-warn) 55%,transparent);background:color-mix(in srgb,var(--f10-warn) 10%,var(--f10-raised));color:var(--f10-warn)}',
      '.f10-mon-pill--bad{border-color:color-mix(in srgb,var(--f10-bad) 55%,transparent);background:color-mix(in srgb,var(--f10-bad) 11%,var(--f10-raised));color:var(--f10-bad);font-weight:700}',
      '.f10-mon-trigger{min-height:24px;padding:2px 8px;border-radius:5px;border:1px solid var(--f10-line);background:var(--f10-raised);color:var(--f10-ink);font:inherit;font-size:11.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:4px;white-space:nowrap;flex:none;transition:background .15s,border-color .15s}',
      '.f10-mon-trigger:hover{border-color:var(--f10-accent);background:var(--f10-accent-soft)}',
      '.f10-mon-trigger--warn{border-color:color-mix(in srgb,var(--f10-warn) 55%,transparent);background:color-mix(in srgb,var(--f10-warn) 11%,var(--f10-surface));color:var(--f10-warn)}',
      '.f10-mon-trigger--warn:hover{border-color:var(--f10-warn);background:color-mix(in srgb,var(--f10-warn) 18%,var(--f10-surface))}',
      '.f10-mon-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}',
      '.f10-mon-metric-card{padding:9px 11px;border:1px solid var(--f10-line);border-radius:8px;background:var(--f10-raised);display:flex;flex-direction:column;gap:6px}',
      '.f10-mon-metric-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:12px}',
      '.f10-mon-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;border-bottom:1px solid var(--f10-line)}',
      '.f10-mon-tabs{display:flex;align-items:center;gap:4px;overflow-x:auto;white-space:nowrap}',
      '.f10-mon-tab{position:relative;min-height:32px;border:0;background:transparent;color:var(--f10-faint);font:inherit;font-size:12.5px;font-weight:600;padding:5px 10px;cursor:pointer;display:inline-flex;align-items:center;gap:5px}',
      '.f10-mon-tab[aria-selected=true]{color:var(--f10-ink)}',
      '.f10-mon-tab[aria-selected=true]::after{content:"";position:absolute;left:6px;right:6px;bottom:0;border-bottom:2px solid var(--f10-accent)}',
      '.f10-res-meter{appearance:none;border:0 solid;border-radius:999px;overflow:clip;width:100%;height:6px;background:var(--f10-line);flex:none}',
      '.f10-res-meter::-webkit-progress-bar{background:transparent}',
      '.f10-res-meter::-webkit-progress-value{background:var(--meter-color,var(--f10-accent));border-radius:999px;transition:inline-size .25s ease}',
      '.f10-res-meter::-moz-progress-bar{background:var(--meter-color,var(--f10-accent));border-radius:999px}',
      '.f10-mon-section{display:flex;flex-direction:column;gap:6px}',
      '.f10-mon-section-title{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;font-weight:700;color:var(--f10-faint)}',
      '.f10-mon-row{min-height:30px;padding:6px 10px;border:1px solid var(--f10-line);border-radius:6px;background:var(--f10-raised);display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.f10-mon-row[data-selected=true]{border-color:var(--f10-accent);background:var(--f10-accent-soft)}',
      '.f10-mon-row--warn{border-color:color-mix(in srgb,var(--f10-warn) 55%,transparent);background:color-mix(in srgb,var(--f10-warn) 10%,var(--f10-raised))}',
      '.f10-mon-row-main{min-height:24px;flex:1 1 auto;min-width:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;padding:0;cursor:pointer;display:flex;align-items:center;gap:6px}',
      '.f10-mon-row-main:hover{color:var(--f10-accent)}',
      '.f10-smooth-details::details-content{interpolate-size:allow-keywords;overflow:clip;contain:layout}',
      '.f10-smooth-details:not([open])::details-content{block-size:0}',
      '.f10-smooth-details>summary{list-style:none;min-height:24px;padding:3px 7px;cursor:pointer;display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--f10-faint)}',
      '.f10-smooth-details>summary::-webkit-details-marker{display:none}',
      '.f10-smooth-details[open]>summary svg{transform:rotate(90deg)}',
      '@media(prefers-reduced-motion:no-preference){.f10-smooth-details::details-content{transition:block-size .2s ease-out,content-visibility .2s ease-out allow-discrete}.f10-smooth-details>summary svg{transition:transform .16s ease}.f10-spin{animation:f10spin 1.1s linear infinite}}',
      '@keyframes f10spin{to{transform:rotate(360deg)}}',
      '.f10-pipe{border:1px solid var(--f10-line);border-radius:8px;background:var(--f10-raised);padding:7px 10px;display:flex;flex-direction:column;gap:6px}',
      '.f10-pipe-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px}',
      '.f10-pipe-steps{display:flex;align-items:center;gap:5px;flex-wrap:wrap;font-size:11.5px}',
      '.f10-pipe-step{padding:3px 8px;border-radius:6px;border:1px solid var(--f10-line);background:var(--f10-surface);display:inline-flex;align-items:center;gap:5px;color:var(--f10-faint)}',
      '.f10-pipe-step[data-state=running]{border-color:var(--f10-accent);background:var(--f10-accent-soft);color:var(--f10-ink);font-weight:600}',
      '.f10-pipe-step[data-state=ok]{border-color:color-mix(in srgb,var(--f10-ok) 45%,transparent);background:color-mix(in srgb,var(--f10-ok) 10%,var(--f10-surface));color:var(--f10-ink)}',
      '.f10-pipe-step[data-state=failed]{border-color:color-mix(in srgb,var(--f10-bad) 50%,transparent);background:color-mix(in srgb,var(--f10-bad) 10%,var(--f10-surface));color:var(--f10-bad)}',
      '.f10-pipe-subs{display:flex;align-items:center;gap:5px;flex-wrap:wrap;padding-left:6px;font-size:11px;color:var(--f10-faint)}',
      '.f10-pipe-sub{padding:1px 6px;border-radius:4px;border:1px solid var(--f10-line);background:var(--f10-surface);display:inline-flex;align-items:center;gap:4px}',
      '.f10-dlg{border:1px solid var(--f10-line-strong);border-radius:10px;background:var(--f10-surface);color:var(--f10-ink);padding:0;width:min(420px,calc(100vw - 32px));box-shadow:var(--f10-shadow-lg)}',
      '.f10-dlg:modal{overscroll-behavior:contain}',
      '.f10-dlg::backdrop{background:var(--f10-backdrop);overflow:hidden;overscroll-behavior:contain}',
      '@media(max-width:860px){.f10-shell{grid-template-columns:minmax(0,1fr)}.f10-mobile-bar{display:flex}.f10-sidebar{display:none}.f10-sidebar[data-open=true]{display:flex;max-height:48vh;border-right:0;border-bottom:1px solid var(--f10-line)}.f10-head{padding:10px 12px}.f10-body{padding:10px 12px}.f10-tabs{padding:0 12px}.f10-mon-metrics{grid-template-columns:1fr}}',
    ].join('\n')

    function icon(name) {
      const path = ICONS[name]
      return path ? h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true }, h('path', { d: path })) : null
    }

    function readPrefs() {
      try {
        if (typeof localStorage === 'undefined') return {}
        return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}
      } catch {
        return {}
      }
    }

    function writePrefs(patch) {
      try {
        if (typeof localStorage === 'undefined') return
        const next = { ...readPrefs(), ...patch }
        localStorage.setItem(PREFS_KEY, JSON.stringify(next))
        return true
      } catch {
        // ignore storage failures
      }
    }

    async function json(path, options) {
      const response = await fetch(API + path, options)
      const text = await response.text()
      let body = null
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        const detail = text.trim().slice(0, 120) || '响应非 JSON'
        throw new Error(`接口请求失败（HTTP ${response.status}：${detail}），若刚更新插件请重启 DSH`)
      }
      if (!response.ok) throw new Error(body?.error || `请求失败（HTTP ${response.status}）`)
      return body
    }

    function createUpdateStore() {
      let update = null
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
          try {
            const result = await json('/update', { signal })
            if (signal.aborted) return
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

    function UpdateNotice({ updates, hasRunningProjects }) {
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

    function isGcLog(line) {
      // JDK 8 的时间戳可选。新版 JVM 用 [gc]、[gc,heap] 等标签。
      return (/^\s*(?:\d{4}-\d\d-\d\dT[\d:.+-]+Z?:\s*)?(?:\d+(?:\.\d+)?:\s*)?\[(?:Full )?GC(?:--)?\s+(?:\(|\[|\d|pause\b|remark\b|cleanup\b|concurrent-)/.test(line)
        || /^\s*(?:\[[^\]]+\])*\[gc(?:,[\w-]+)*\s*\]/.test(line))
        && !line.includes('OutOfMemoryError')
    }

    const exceptionHeader = /^\s*(?:Exception in thread "[^"]+"\s+)?(?:[\w$]+\.)*[\w$]*(?:Exception|Error)(?::|$)/

    function isError(line) {
      return /\b(?:ERROR|FATAL|SEVERE|BUILD FAILED|BUILD FAILURE)\b|^\s*Caused by:|\b\w+(?:Exception|Error):/i.test(line)
        || exceptionHeader.test(line)
    }

    function filterLogs(logs, view, errorsOnly, text) {
      const matches = index => !text || logs[index].toLowerCase().includes(text)
      const visible = []
      let trace = []
      function finishTrace() {
        if (trace.some(matches)) visible.push(...trace)
        trace = []
      }
      for (let i = 0; i < logs.length; i++) {
        const line = logs[i]
        // 穿插在异常里的 GC 记录不应截断调用栈。
        if ((view !== 'all' || errorsOnly) && isGcLog(line) !== (view === 'gc')) continue
        if (!errorsOnly) {
          if (matches(i)) visible.push(i)
        } else if (trace.length && (exceptionHeader.test(line)
          || /^\s*(?:at\s+\S+\(|Caused by:|Suppressed:|\.\.\. \d+ (?:more|common frames omitted))/.test(line))) {
          trace.push(i)
        } else {
          if (trace.length) finishTrace()
          if (isError(line)) trace.push(i)
        }
      }
      finishTrace()
      return { lines: visible.map(i => logs[i]), lastIndex: visible.at(-1) ?? -1 }
    }

    function mergeLogPage(previous, current) {
      if (!current?.logKeep) return current
      const oldLines = previous?.logs
      if (!Array.isArray(oldLines) || current.logKeep > oldLines.length) {
        return { ...current, logCursor: '' }
      }
      if (!current.logs.length && current.logKeep === oldLines.length) {
        return { ...current, logs: oldLines }
      }
      return { ...current, logs: oldLines.slice(-current.logKeep).concat(current.logs) }
    }

    function normKey(dirPath) {
      return String(dirPath || '').trim().replace(/[\\/]+$/, '').toLowerCase()
    }

    function formatIsoTime(iso) {
      if (!iso) return ''
      try {
        const d = new Date(iso)
        return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':')
      } catch {
        return ''
      }
    }

    function formatMemGb(bytes) {
      const n = Number(bytes)
      if (!Number.isFinite(n) || n <= 0) return ''
      return `${(n / (1024 ** 3)).toFixed(1)} GB`
    }

    function formatDurationLabel(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
      const sec = ms / 1000
      if (sec < 60) {
        return sec < 10 ? `${sec.toFixed(1)}秒` : `${Math.floor(sec)}秒`
      }
      const m = Math.floor(sec / 60)
      const rem = Math.floor(sec % 60)
      return `${m}分${String(rem).padStart(2, '0')}秒`
    }

    function getRunElapsedMs(rt, nowMs) {
      if (!rt) return null
      if (rt.status === 'running' && typeof rt.readyDurationMs === 'number') return rt.readyDurationMs
      if ((rt.status === 'stopped' || rt.status === 'failed') && rt.endedAtMs && rt.startedAtMs) {
        return Math.max(0, rt.endedAtMs - rt.startedAtMs)
      }
      if (rt.active && rt.startedAtMs) return Math.max(0, nowMs - rt.startedAtMs)
      return null
    }

    function getStageDurationMs(st, nowMs) {
      if (!st) return null
      if (st.status === 'running' && st.startedAtMs) return Math.max(0, nowMs - st.startedAtMs)
      return typeof st.durationMs === 'number' ? st.durationMs : null
    }

    function readF9Prefs(projectDir, targetProject = null) {
      const prefs = readPrefs()
      const defaults = prefs.f9Defaults || {}
      const proj = (projectDir && prefs.projectPrefs?.[projectDir]) || {}
      const jrebelJar = proj.jrebelJar ?? defaults.jrebelJar ?? ''
      const effectiveJrebelJar = jrebelJar || targetProject?.maven?.toolchain?.jrebelJar || ''
      const hasAnyRebelXml = Boolean(
        targetProject?.maven?.hasRebelXml || targetProject?.maven?.relatedModules?.some(m => m.hasRebelXml),
      )
      return {
        syncModules: proj.syncModules !== undefined ? Boolean(proj.syncModules) : true,
        moduleSyncMode: ['parallel', 'legacy'].includes(proj.moduleSyncMode) ? proj.moduleSyncMode : 'reactor',
        jrebel: proj.jrebel !== undefined ? Boolean(proj.jrebel) : Boolean(effectiveJrebelJar && hasAnyRebelXml),
        javaHome: proj.javaHome ?? defaults.javaHome ?? '',
        mavenBin: proj.mavenBin ?? defaults.mavenBin ?? '',
        mavenSettings: proj.mavenSettings ?? defaults.mavenSettings ?? '',
        jvmMemoryOptions: typeof proj.jvmMemoryOptions === 'string' ? proj.jvmMemoryOptions : '',
        jrebelJar,
      }
    }

    function f9StartupPlan(root, projects, edits = {}, suggest = false) {
      const scope = app => normKey(app.workspaceRoot || app.workspaceId || app.groupPath).replaceAll('/', '\\')
      const apps = new Map(projects.filter(app => app.framework === 'f9' && scope(app) === scope(root))
        .map(app => [app.directory, app]))
      const saved = readPrefs().projectPrefs || {}
      const config = dir => edits[dir] || saved[dir]?.f9Startup || {}
      const ports = new Map()
      const depths = new Map()
      const stack = []
      const nodes = []
      const stages = []
      const warnings = new Set()
      const additions = {}
      let error = ''
      function visit(app) {
        const dir = app.directory
        if (depths.has(dir)) return depths.get(dir)
        if (stack.some(p => p.directory === dir)) throw new Error('循环依赖：' + [...stack, app].map(p => p.name).join(' → '))
        const port = Number(app.port)
        if (port && ports.has(port)) throw new Error('端口 ' + port + ' 冲突，' + ports.get(port) + ' 和 ' + app.name + ' 不能同时启动。')
        if (port) ports.set(port, app.name)
        stack.push(app)
        const prefs = config(dir)
        const dependsOn = new Set(prefs.dependsOn || [])
        for (const hint of app.startupHints || []) {
          if (suggest && apps.has(hint.directory) && !dependsOn.has(hint.directory)) {
            dependsOn.add(hint.directory)
            additions[dir] = { ...prefs, dependsOn: [...dependsOn] }
          }
          if (dependsOn.has(hint.directory) && hint.warning) warnings.add(hint.warning)
        }
        let depth = 0
        for (const dependency of dependsOn) {
          const child = apps.get(dependency)
          if (!child) throw new Error(app.name + ' 的前置应用不在当前工作区，请移除或重新添加：' + dependency)
          depth = Math.max(depth, visit(child) + 1)
        }
        stack.pop()
        depths.set(dir, depth)
        ;(stages[depth] ||= []).push(app)
        const node = { directory: dir, dependsOn: [...dependsOn] }
        const { path = '', method = 'GET', expect = '', proxyPort = '' } = prefs.probe || {}
        if (path || expect || proxyPort) {
          if (path.length > 512 || !/^\/[A-Za-z0-9_.~/-]*$/.test(path) || path.includes('//') || path.split('/').some(s => s === '.' || s === '..')) {
            throw new Error(app.name + ' 的检查路径应以 / 开头，填写应用内路径，不含域名和查询参数。')
          }
          if (!expect.trim() || expect.length > 256) throw new Error('请为 ' + app.name + ' 填写成功响应包含的文本，最多 256 字。')
          const proxy = Number(proxyPort)
          if (proxyPort && (!Number.isInteger(proxy) || proxy < 1 || proxy > 65535 || proxy === port)) {
            throw new Error('本机代理端口需为 1–65535 的整数，且不能与应用端口相同。')
          }
          node.probe = { path, method, expect, ...(proxyPort ? { proxyPort: proxy } : {}) }
        }
        if (prefs.jarText !== undefined || prefs.skipJars) {
          node.skipJars = [...new Set((prefs.jarText ?? prefs.skipJars.join(',')).split(/[\s,，]+/).filter(Boolean))]
          if (node.skipJars.some(jar => !/^[a-z0-9_][a-z0-9._+-]*\.jar$/i.test(jar))) {
            throw new Error('请填写完整的 JAR 文件名，不支持路径或通配符。')
          }
        }
        nodes.push(node)
        return depth
      }
      try { visit(root) } catch (e) { error = e.message }
      return { nodes, stages, warnings: [...warnings], additions, apps, config, current: config(root.directory),
        layout: saved[root.directory]?.f9StartupLayout || {}, error }
    }

    function flowSymbol(role) {
      const layer = 'M16 3 29 10 16 17 3 10Z'
      return h('svg', { className: 'f10-flow-symbol', 'data-role': role, viewBox: '0 0 32 32', 'aria-hidden': true },
        role === 'target' ? [
          h('rect', { key: 'screen', x: 2.5, y: 5, width: 27, height: 22, rx: 4, fill: 'currentColor', fillOpacity: .1 }),
          h('path', { key: 'bar', d: 'M3 12H29M7 8.5h.3m3 0h.3M14 16l6 3.5L14 23Z', fill: 'currentColor' }),
        ] : role === 'middle' ? [
          h('path', { key: 'layers', d: 'M3 16 16 23 29 16M3 22 16 29 29 22' }),
          h('path', { key: 'top', d: layer, fill: 'currentColor', fillOpacity: .32 }),
        ] : [5, 18].map(y => h('g', { key: y, transform: 'translate(3 ' + y + ')' },
          h('rect', { width: 26, height: 9, rx: 3, fill: 'currentColor', fillOpacity: .16 }),
          h('path', { d: 'M5 4.5h.3m3.2 0h.3M17 4.5h4' }))))
    }

    // 位置只控制当前视图。启动仍按实际连线计算，未接入目标的应用不会提交。
    function startupCanvas(root, plan, preview, edits, layout, flow, setFlow, move, connect, disconnect, viewport, scrollRef) {
      const vertical = viewport < 600
      const w = vertical ? Math.max(176, Math.min(280, viewport - 64)) : Math.max(158, Math.min(204, Math.floor((viewport - 156) / 3)))
      const hgt = vertical ? 72 : 118
      const row = hgt + (vertical ? 48 : 34), col = w + Math.min(90, Math.max(39, Math.floor((viewport - 3 * w - 42) / 2)))
      const target = root.directory
      const positions = new Map()
      const stages = new Map()
      const edges = []
      const apps = plan.apps
      const grouped = [], loose = []
      // 用户可以从中间层开始连线。尚未连到目标的子图也按顺序排版。
      const depths = new Map()
      function collect(dir, groups) {
        if (depths.has(dir)) return depths.get(dir)
        depths.set(dir, 0)
        const actual = plan.config(dir).dependsOn || []
        const sources = preview.additions[dir]?.dependsOn || actual
        let depth = 0
        for (const from of sources) {
          if (!apps.has(from)) continue
          depth = Math.max(depth, collect(from, groups) + 1)
          const kind = !actual.includes(from) ? 'hint' : groups === grouped ? 'linked' : 'loose'
          edges.push({ from, to: dir, kind })
        }
        depths.set(dir, depth)
        if (groups === grouped) stages.set(dir, depth)
        ;(groups[depth] ||= []).push(dir)
        return depth
      }
      collect(target, grouped)
      for (const dir of Object.keys(edits)) if (apps.has(dir) && edits[dir].dependsOn?.length) collect(dir, loose)
      const cols = grouped.length === 1 ? loose.length + 1 : Math.max(grouped.length, loose.length)
      const rows = groups => Math.max(1, ...groups.map(stage => stage?.length || 0))
      const skips = edges.filter(e => depths.get(e.to) - depths.get(e.from) > 1)
      const pad = (vertical ? 26 : 38) + Math.max(0, skips.length - 1) * 14
      const nominal = vertical ? Math.max(viewport, (Math.max(rows(grouped), rows(loose)) - 1) * col + w + 2 * pad)
        : Math.max(viewport, (cols - 1) * col + w + 36)
      const place = (groups, offset) => groups.forEach((stage, i) => stage.forEach((dir, j) => {
        const x = vertical ? (j - (stage.length - 1) / 2) : (i - (groups.length - 1) / 2)
        const y = vertical ? i : (rows(groups) - stage.length) / 2 + j
        positions.set(dir, layout[dir] || { left: Math.round((nominal - w) / 2 + col * x), top: pad + row * (offset + y) })
      }))
      // 尚未接入的关系与启动目标分开展示，保留中间步骤的相对位置。
      if (grouped.length === 1 && loose.length && !vertical) {
        place([...loose, [target]], 0)
      } else {
        place(grouped, 0)
        place(loose, vertical ? grouped.length : rows(grouped))
      }
      const drag = flow.drag
      if (drag && !drag.pin && drag.point) positions.set(drag.dir, drag.point)
      const tray = [...apps.keys()].filter(dir => !positions.has(dir))
      const trayY = Math.max(...[...positions.values()].map(p => p.top + hgt)) + (vertical ? 22 : 30)
      const batchSize = Math.max(1, Math.floor((nominal - 22) / 195))
      const tileWidth = Math.min(208, Math.floor((nominal - 36) / batchSize) - 14)
      tray.forEach((dir, index) => positions.set(dir, {
        left: Math.round((nominal - Math.min(tray.length, batchSize) * (tileWidth + 14) + 14) / 2) + index % batchSize * (tileWidth + 14),
        top: trayY + 27 + Math.floor(index / batchSize) * 44,
      }))
      const width = Math.max(nominal, ...[...positions].map(([dir, p]) => p.left + (tray.includes(dir) ? tileWidth : w) + 18))
      const height = tray.length ? trayY + 36 + Math.ceil(tray.length / batchSize) * 44 : trayY + 5
      function anchor(dir, output) {
        const point = positions.get(dir)
        if (tray.includes(dir)) return { x: point.left + tileWidth, y: point.top + 17 }
        return vertical ? { x: point.left + w / 2, y: point.top + (output ? hgt : 0) }
          : { x: point.left + (output ? w : 0), y: point.top + hgt / 2 }
      }
      function curve(a, b, lane = -1) {
        // 竖向布局交换主轴与次轴，跨级连线从卡片外侧绕行。
        const [x, y, endX, endY] = vertical ? [a.y, a.x, b.y, b.x] : [a.x, a.y, b.x, b.y]
        const pt = (u, v) => vertical ? v + ' ' + u : u + ' ' + v
        const lead = vertical ? 17 : Math.min(34, Math.round((col - w) * .43))
        if (lane >= 0 || x >= endX) {
          const outside = !vertical && y > endY ? trayY - 15 - 14 * lane : 14 + 14 * lane
          const side = lane >= 0 ? outside : Math.max(7, Math.min(y, endY) - (vertical ? w : hgt) / 2 - 16)
          const first = Math.min((vertical ? height : width) - 4, x + lead)
          const last = Math.max(4, endX - lead)
          const bend = Math.min(12, Math.abs(last - first) / 3) * Math.sign(last - first)
          return 'M' + pt(x, y) + ' C' + pt(first, y) + ' ' + pt(first, side) + ' ' + pt(first + bend, side) +
            ' L' + pt(last - bend, side) + ' C' + pt(last, side) + ' ' + pt(last, endY) + ' ' + pt(endX, endY)
        }
        const mid = (x + endX) / 2
        return 'M' + pt(x, y) + ' C' + pt(mid, y) + ' ' + pt(mid, endY) + ' ' + pt(endX, endY)
      }
      function start(e, dir, pin) {
        if (e.button !== 0) return
        e.stopPropagation()
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        setFlow({ ...flow, drag: { dir, pin, id: e.pointerId, x: e.clientX, y: e.clientY } })
      }
      function activate(dir, pin) {
        if (!flow.pin && pin === 'add') return connect(dir, flow.selected || target)
        if (flow.pin && flow.pin.dir !== dir) {
          const first = flow.pin
          return first.pin === 'out' ? connect(first.dir, dir) : connect(dir, first.dir)
        }
        setFlow({ ...flow, drag: null, error: '', selected: dir, pin: pin && !flow.pin ? { dir, pin } : null })
      }
      function update(e, finish) {
        if (!drag || e.pointerId !== drag.id) return
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y
        if (Math.abs(dx) + Math.abs(dy) < 4) {
          if (finish) activate(drag.dir, drag.pin)
          return
        }
        const rect = e.currentTarget.getBoundingClientRect()
        const x = e.clientX - rect.left, y = e.clientY - rect.top
        if (drag.pin) {
          const hit = [...positions].find(([dir, p]) => {
            const candidate = tray.includes(dir)
            return x >= p.left - 12 && x <= p.left + (candidate ? tileWidth : w) + 12 &&
              y >= p.top - 10 && y <= p.top + (candidate ? 34 : hgt) + 10
          })?.[0]
          if (!finish) return setFlow({ ...flow, drag: { ...drag, point: { x, y }, hit } })
          if (hit) return drag.pin !== 'in' ? connect(drag.dir, hit) : connect(hit, drag.dir)
          setFlow({ ...flow, drag: null, pin: null })
        } else {
          const origin = drag.origin || positions.get(drag.dir)
          const point = { left: Math.max(20, Math.round(origin.left + dx)), top: Math.max(12, Math.round(origin.top + dy)) }
          if (!finish) return setFlow({ ...flow, drag: { ...drag, origin, point } })
          move(drag.dir, point)
        }
      }
      const cancel = () => setFlow({ ...flow, pin: null, drag: null, error: '' })
      const keyboard = (e, fn) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn() }
      }
      return h('div', { className: 'f10-flow-scroll', ref: scrollRef },
        h('div', { className: 'f10-flow', role: 'group', 'aria-label': '启动顺序', 'data-vertical': vertical, style: { width, height, marginLeft: '0px' },
          onPointerMove: e => update(e, false), onPointerUp: e => update(e, true), onPointerCancel: cancel,
          onKeyDown: e => { if (e.key === 'Escape') cancel() },
          onPointerDown: e => { if (!e.target.closest('.f10-flow-node,.f10-flow-edge')) cancel() },
        },
        h('svg', { className: 'f10-flow-lines' },
          edges.map(edge => {
            const { from, to, kind } = edge
            const a = anchor(from, true), b = anchor(to, false)
            if (vertical) b.y -= 10
            else b.x -= 10
            const d = curve(a, b, skips.indexOf(edge))
            const hint = kind === 'hint'
            const label = (hint ? '连接 ' : '断开 ') + apps.get(from).name + ' → ' + apps.get(to).name
            const toggle = () => hint ? connect(from, to) : disconnect(from, to)
            return h('g', { key: from + '>' + to, role: 'button', className: 'f10-flow-edge', tabIndex: 0,
              'data-kind': kind, 'data-bypass': skips.includes(edge), 'aria-label': label, onClick: toggle,
              onKeyDown: e => !hint && e.key === 'Delete' ? toggle() : keyboard(e, toggle),
            }, h('path', { d }), h('title', null, label), h('path', { d }),
            h('path', { transform: 'translate(' + b.x + ' ' + b.y + ')', d: vertical ? 'M-4 -6l4 6 4-6' : 'M-6 -4l6 4-6 4', strokeDasharray: 'none' }))
          }),
          drag?.pin && drag.point ? h('path', { strokeDasharray: '4 4', pointerEvents: 'none',
            d: drag.pin === 'in' ? curve(drag.point, anchor(drag.dir, false))
              : 'M' + anchor(drag.dir, true).x + ' ' + anchor(drag.dir, true).y + ' L' + drag.point.x + ' ' + drag.point.y,
          }) : null),
        tray.length ? h('div', { className: 'f10-flow-tray', style: { top: trayY } }, '可添加应用') : null,
        [...positions].map(([dir, point]) => {
          const app = dir === target ? root : apps.get(dir)
          const status = app.runtime?.status || 'idle'
          const stage = stages.get(dir)
          const pin = side => h('button', {
            className: 'f10-flow-pin', 'data-pin': side, type: 'button',
            'aria-pressed': flow.pin?.dir === dir && flow.pin.pin === side,
            'aria-label': side === 'out' ? '从 ' + app.name + ' 连线' : '连入 ' + app.name,
            title: side === 'out' ? '拖到要后启动的应用' : '拖到要先启动的应用',
            onPointerDown: e => start(e, dir, side),
            onKeyDown: e => { e.stopPropagation(); if (e.key === 'Escape') cancel() },
            onClick: e => { if (!e.detail) activate(dir, side) },
          })
          if (tray.includes(dir)) {
            const add = () => flow.pin ? activate(dir) : connect(dir, flow.selected || target)
            return h('div', { key: dir, className: 'f10-flow-node f10-flow-option', tabIndex: 0, role: 'group',
              title: '点击加入所选应用的前置步骤，或拖到要后启动的应用 · ' + dir,
              'aria-label': '配置 ' + app.name, 'data-drop': drag?.hit === dir,
              style: { ...point, width: tileWidth, height: 34 },
              onPointerDown: e => start(e, dir, 'add'), onKeyDown: e => keyboard(e, add),
            }, icon('plus'), h('span', { className: 'f10-flow-name' }, app.name), h('code', null, ':' + app.port), pin('out'))
          }
          return h('div', { key: dir, className: 'f10-flow-node', tabIndex: 0, role: 'group', title: dir,
            'aria-label': '配置 ' + app.name, 'data-selected': (flow.selected || target) === dir, 'data-target': dir === target,
            'data-linked': stages.has(dir), 'data-drag': drag?.dir === dir && !drag.pin, 'data-drop': drag?.hit === dir,
            style: { ...point, width: w, height: hgt },
            onPointerDown: e => start(e, dir), onKeyDown: e => keyboard(e, () => activate(dir)),
          },
          stage != null ? h('span', { className: 'f10-flow-number', 'aria-label': '第 ' + (stage + 1) + ' 步' }, String(stage + 1).padStart(2, '0')) : null,
          dir === target ? h('span', { className: 'f10-flow-goal' }, '目标') : null,
          flowSymbol(dir === target ? 'target' : stage ? 'middle' : 'source'),
          h('div', { className: 'f10-flow-name' }, app.name),
          h('div', { className: 'f10-flow-meta' }, h('i', { className: 'f10-flow-state', 'data-status': status }),
            status === 'idle' ? '未启动' : states[status] || status, h('code', null, ':' + (app.port || '?'))),
          pin('in'), dir !== target ? pin('out') : null)
        })))
    }

    function readF9MemoryForm(options = '') {
      const raw = options.trim()
      const values = {}
      let mode = raw ? 'custom' : 'inherit'
      for (const argument of raw.match(/\S+/g) || []) {
        const field = JVM_MEMORY_FIELDS.find(item => argument.startsWith(item.flag))
        const size = field && /^(\d+)([kmg]?)$/i.exec(argument.slice(field.flag.length))
        const units = { '': 1 / (1024 ** 2), k: 1 / 1024, m: 1, g: 1024 }
        const mb = size ? Number(size[1]) * units[size[2].toLowerCase()] : NaN
        if (!Number.isSafeInteger(mb) || mb <= 0 || values[field.key] !== undefined) {
          mode = 'advanced'
          break
        }
        values[field.key] = String(mb)
      }
      const form = { mode, values, raw }
      return { ...form, saved: writeF9MemoryForm(form) }
    }

    function writeF9MemoryForm({ mode, values, raw }) {
      if (mode === 'inherit') return ''
      if (mode === 'advanced') return raw.trim()
      return JVM_MEMORY_FIELDS
        .filter(field => values[field.key])
        .map(field => field.flag + values[field.key] + 'm')
        .join(' ')
    }

    function resolveEffectiveUrl(app, runtime, customVisitPath) {
      if (!app) return ''
      const isFe = app.framework === 'frontend'
      const rawDefault = (isFe ? (runtime?.url || app.url) : app.url) || ''
      const custom = typeof customVisitPath === 'string' ? customVisitPath.trim() : ''
      if (!custom) return rawDefault
      if (/^https?:\/\//i.test(custom)) return custom
      let origin = ''
      try {
        if (rawDefault) origin = new URL(rawDefault).origin
      } catch {
        origin = ''
      }
      if (!origin && app.port) origin = 'http://localhost:' + app.port
      if (!origin) return rawDefault
      return origin + (custom.startsWith('/') ? custom : '/' + custom)
    }

    function frameworkBadgeClass(framework) {
      if (framework === 'f9') return 'f10-badge--f9'
      if (framework === 'frontend') return 'f10-badge--fe'
      return 'f10-badge--f10'
    }

    const JAVA_KEYWORDS = new Set([
      'package', 'import', 'public', 'private', 'protected', 'class', 'interface', 'enum', 'record',
      'extends', 'implements', 'static', 'final', 'abstract', 'synchronized', 'volatile', 'transient',
      'native', 'void', 'boolean', 'byte', 'short', 'int', 'long', 'char', 'float', 'double',
      'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue',
      'try', 'catch', 'finally', 'throw', 'throws', 'new', 'this', 'super', 'instanceof', 'true', 'false', 'null',
    ])

    function highlightNeedle(text, needle, keyPrefix) {
      if (!needle || !text) return text
      const lower = text.toLowerCase()
      const idx = lower.indexOf(needle)
      if (idx < 0) return text
      const out = []
      let pos = 0
      let cur = idx
      let k = 0
      while (cur >= 0) {
        if (cur > pos) out.push(text.slice(pos, cur))
        out.push(h('mark', { key: `${keyPrefix}-m${k++}`, className: 'f10-dbg-mark' }, text.slice(cur, cur + needle.length)))
        pos = cur + needle.length
        cur = lower.indexOf(needle, pos)
      }
      if (pos < text.length) out.push(text.slice(pos))
      return out
    }

    function isObjectRefValue(val) {
      const s = String(val || '').trim()
      return Boolean(s && (s.startsWith('instance of ') || s.startsWith('{') || /@[0-9a-f]+/i.test(s)))
    }

    function formatInlineValue(val, maxLen = 36) {
      const s = String(val ?? '').replace(/\s+/g, ' ').trim()
      return s.length > maxLen ? s.slice(0, maxLen - 1) + '…' : s
    }

    function extractLineIdentifiers(lineText) {
      const trimmed = String(lineText || '').trimStart()
      if (!trimmed || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('//')) return []
      const tokenRe = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*$|\/\*.*?\*\/|@[A-Za-z_]\w*|\b([A-Za-z_$]\w*)\b/g
      const out = []
      const seen = new Set()
      let m
      while ((m = tokenRe.exec(lineText)) !== null) {
        const id = m[1]
        if (!id || JAVA_KEYWORDS.has(id) || seen.has(id)) continue
        const after = lineText.slice(tokenRe.lastIndex).trimStart()
        if (after.startsWith('(')) continue
        seen.add(id)
        out.push(id)
      }
      return out
    }

    function renderJavaLine(lineText, findNeedle = '', { interactive = false } = {}) {
      if (!lineText) return ' '
      const trimmed = lineText.trimStart()
      if (trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('//')) {
        return h('span', { className: 'f10-j-com' }, highlightNeedle(lineText, findNeedle, 'c'))
      }
      const tokenRe = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*$|\/\*.*?\*\/|@[A-Za-z_]\w*|\b[A-Za-z_]\w*\b|\b\d+(?:\.\d+)?[lLfFdD]?\b)/g
      const nodes = []
      let last = 0
      let match
      let idx = 0
      while ((match = tokenRe.exec(lineText)) !== null) {
        if (match.index > last) {
          nodes.push(highlightNeedle(lineText.slice(last, match.index), findNeedle, `t${idx++}`))
        }
        const tok = match[0]
        let cls = ''
        if (tok.startsWith('//') || tok.startsWith('/*')) cls = 'f10-j-com'
        else if (tok.startsWith('"') || tok.startsWith("'")) cls = 'f10-j-str'
        else if (tok.startsWith('@')) cls = 'f10-j-ann'
        else if (/^\d/.test(tok)) cls = 'f10-j-num'
        else if (JAVA_KEYWORDS.has(tok)) cls = 'f10-j-kw'
        const content = highlightNeedle(tok, findNeedle, `s${idx++}`)
        if (!cls && interactive) {
          const after = lineText.slice(tokenRe.lastIndex).trimStart()
          const isCall = after.startsWith('(')
          if (!isCall) {
            const before = lineText.slice(0, match.index)
            const chainMatch = before.match(/((?:[A-Za-z_$][\w$]*\.)+)$/)
            const expr = chainMatch ? `${chainMatch[1]}${tok}` : tok
            nodes.push(h('span', { key: `k${idx}`, className: 'f10-j-id', 'data-expr': expr }, content))
          } else {
            nodes.push(content)
          }
        } else {
          nodes.push(cls ? h('span', { key: `k${idx}`, className: cls }, content) : content)
        }
        last = tokenRe.lastIndex
      }
      if (last < lineText.length) {
        nodes.push(highlightNeedle(lineText.slice(last), findNeedle, `e${idx}`))
      }
      return nodes.length ? nodes : ' '
    }

    function field(label, control, fullWidth = false, key) {
      return h('label', { key, className: 'f10-field' + (fullWidth ? ' f10-field--full' : '') },
        h('span', { className: 'f10-field-label' }, label), control)
    }

    function stateWeight(status) {
      if (status === 'running') return 0
      if (status === 'waiting-debugger' || status === 'starting' || status === 'stopping') return 1
      if (status === 'failed') return 2
      return 3
    }

    function parseRgbLuminance(color) {
      const m = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d+(?:\.\d+)?))?\s*\)$/i.exec(String(color || '').trim())
      if (!m) return null
      const alpha = m[4] == null ? 1 : Number(m[4])
      if (alpha < 0.2) return null
      return 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])
    }

    function readExplicitTheme(el) {
      if (!el) return ''
      const attr = el.getAttribute?.('data-theme') || el.getAttribute?.('data-color-mode')
      if (attr) return /dark/i.test(attr) ? 'dark' : /light/i.test(attr) ? 'light' : ''
      const cls = el.className && String(el.className)
      const hit = /(?:^|\s)(dark|light)(?:\s|$)/i.exec(cls || '')
      return hit ? hit[1].toLowerCase() : ''
    }

    function prefersDarkTheme(panelEl) {
      if (typeof document !== 'undefined') {
        const root = document.documentElement
        const body = document.body
        const hostEls = [panelEl?.parentElement, body, root].filter(Boolean)
        for (const el of hostEls) {
          const explicit = readExplicitTheme(el)
          if (explicit) return explicit === 'dark'
        }
        try {
          if (panelEl) {
            const panelStyle = getComputedStyle(panelEl)
            if (panelStyle.getPropertyValue('--dsw-alias-bg-layer-1').trim()) {
              const lum = parseRgbLuminance(panelStyle.backgroundColor)
              if (lum !== null) return lum < 128
            }
          }
          for (const el of hostEls) {
            const scheme = getComputedStyle(el).getPropertyValue('color-scheme').trim()
            if (/^dark(?:\s|$)/i.test(scheme)) return true
            if (/^light(?:\s|$)/i.test(scheme)) return false
          }
        } catch {
          // ignore computed style errors
        }
      }
      try {
        return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches)
      } catch {
        return false
      }
    }

    function Panel({ sessionId = '', updates }) {
      const initialPrefs = useMemo(() => (sessionId ? {} : readPrefs()), [sessionId])
      const [darkTheme, setDarkTheme] = useState(() => prefersDarkTheme(null))
      const [workspace, setWorkspace] = useState(initialPrefs.workspace || '')
      const [loadedView, setData] = useState(() => (!sessionId && lastWorkspaceView ? { ...lastWorkspaceView, restored: true } : null))
      const data = loadedView?.loadedWorkspace === workspace ? loadedView : null
      const restoredView = Boolean(data?.restored)
      const [viewMode, setViewMode] = useState(initialPrefs.viewMode || 'folder')
      const [selectedFolder, setSelectedFolder] = useState(initialPrefs.selectedFolder || '')
      const [selected, setSelected] = useState(initialPrefs.selected || '')
      const [expandedMap, setExpandedMap] = useState({})
      const [listFilter, setListFilter] = useState('all')
      const [listSearch, setListSearch] = useState('')
      const [mobileListOpen, setMobileListOpen] = useState(false)
      const [activeTab, setActiveTab] = useState('logs')
      const [profile, setProfile] = useState('')
      const [busy, setBusy] = useState(false)
      const [refreshNonce, setRefreshNonce] = useState(0)
      const [connectionError, setConnectionError] = useState('')
      const [actionError, setActionError] = useState('')
      const [search, setSearch] = useState('')
      const [logView, setLogView] = useState(() => {
        const saved = readPrefs().logView
        return LOG_VIEWS.some(([key]) => key === saved) ? saved : 'app'
      })
      const [errorsOnly, setErrorsOnly] = useState(false)
      const [follow, setFollow] = useState(true)

      const [configProject, setConfigProject] = useState('')
      const [configData, setConfigData] = useState(null)
      const [configDraft, setConfigDraft] = useState(null)
      const [configDirty, setConfigDirty] = useState(false)
      const [startupDraft, setStartupDraft] = useState(null)
      const [startupFilter, setStartupFilter] = useState('')
      const [flow, setFlow] = useState({})
      const flowScroll = useRef(null)
      const [flowWidth, setFlowWidth] = useState(760)
      useEffect(() => {
        const scroll = flowScroll.current
        if (!scroll || typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(() => { if (scroll.clientWidth) setFlowWidth(scroll.clientWidth) })
        observer.observe(scroll)
        return () => observer.disconnect()
      }, [activeTab, configProject, configDraft != null, data?.projects?.length])
      const [configLoading, setConfigLoading] = useState(false)
      const [configSaving, setConfigSaving] = useState(false)
      const [configNotice, setConfigNotice] = useState(null)
      const [showPassword, setShowPassword] = useState(false)
      const [syncFrontendProxy, setSyncFrontendProxy] = useState(false)
      const [dbCheckState, setDbCheckState] = useState(null)

      const [rawFileId, setRawFileId] = useState('jdbc.properties')
      const [rawProject, setRawProject] = useState('')
      const [rawLoadedFile, setRawLoadedFile] = useState('')
      const [rawContent, setRawContent] = useState('')
      const [rawSavedContent, setRawSavedContent] = useState('')
      const [rawLoading, setRawLoading] = useState(false)
      const [rawSaving, setRawSaving] = useState(false)
      const [rawNotice, setRawNotice] = useState(null)

      const [debugEnabledInput, setDebugEnabledInput] = useState(true)
      const [debugPortInput, setDebugPortInput] = useState('')
      const [frontendPortInput, setFrontendPortInput] = useState('')
      const [, setPrefsRevision] = useState(0)
      const [customVisitInput, setCustomVisitInput] = useState('')
      const [syncModulesInput, setSyncModulesInput] = useState(true)
      const [moduleSyncModeInput, setModuleSyncModeInput] = useState('reactor')
      const [mavenMenuFor, setMavenMenuFor] = useState('')
      const [mavenMenuAlignLeft, setMavenMenuAlignLeft] = useState(false)
      const mavenActionsRef = useRef(null)
      const mavenButtonRef = useRef(null)
      const [cleanDialog, setCleanDialog] = useState(null)
      const [pendingF9BuildModes, setPendingF9BuildModes] = useState({})
      const pendingF9BuildRef = useRef(new Set())
      const [jrebelInput, setJrebelInput] = useState(false)
      const [javaHomeInput, setJavaHomeInput] = useState('')
      const [mavenBinInput, setMavenBinInput] = useState('')
      const [mavenSettingsInput, setMavenSettingsInput] = useState('')
      const [jvmMemoryForm, setJvmMemoryForm] = useState(() => readF9MemoryForm())
      const jvmMemoryModeRef = useRef(null)
      const focusJvmMemoryRef = useRef('')
      const [jrebelJarInput, setJrebelJarInput] = useState('')

      const [debugState, setDebugState] = useState(null)
      const [debugBusy, setDebugBusy] = useState(false)
      const [debugError, setDebugError] = useState('')
      const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
      const [sourceQuery, setSourceQuery] = useState('')
      const [sourceFiles, setSourceFiles] = useState({ files: [], truncated: false, rootCount: 0 })
      const [sourceTree, setSourceTree] = useState({ rootCount: 0, modules: [], packagesByModule: {}, legacyFallback: false })
      const [sourceTreeExp, setSourceTreeExp] = useState({ modules: {}, pkgs: {} })
      const [sourceTreeLoadingMod, setSourceTreeLoadingMod] = useState('')
      const [sourceFilesProject, setSourceFilesProject] = useState('')
      const [sourceListLoading, setSourceListLoading] = useState(false)
      const [openSource, setOpenSource] = useState(null)
      const [sourceLoading, setSourceLoading] = useState(false)
      const [codeSearchOpen, setCodeSearchOpen] = useState(false)
      const [codeSearchQuery, setCodeSearchQuery] = useState('')
      const [codeMatchIdx, setCodeMatchIdx] = useState(0)
      const [dbgBottomOpen, setDbgBottomOpen] = useState(false)
      const [dbgBottomTab, setDbgBottomTab] = useState('debug')
      const [evalExprInput, setEvalExprInput] = useState('')
      const [evalResult, setEvalResult] = useState(null)
      const [inspectorLogTab, setInspectorLogTab] = useState('console')
      const [debugKeymap, setDebugKeymap] = useState(() => initialPrefs.debugKeymap === 'eclipse' ? 'eclipse' : 'idea')
      const [hoverInspect, setHoverInspect] = useState(null)
      const [expandedLocals, setExpandedLocals] = useState({})

      const [modalMode, setModalMode] = useState('') // '' | 'add' | 'clean' | 'settings' | 'monitor'
      const [addPathInput, setAddPathInput] = useState('')
      const [modalError, setModalError] = useState('')
      const [modalBusy, setModalBusy] = useState(false)
      const [cleanChecked, setCleanChecked] = useState({})
      const [envData, setEnvData] = useState(null)
      const [envDraft, setEnvDraft] = useState(null)
      const [envLoading, setEnvLoading] = useState(false)
      const [envSaving, setEnvSaving] = useState(false)
      const [envNotice, setEnvNotice] = useState(null)
      const [envFocusKey, setEnvFocusKey] = useState('')
      const [envScanning, setEnvScanning] = useState(false)
      const [envScanResult, setEnvScanResult] = useState(null)
      const [toast, setToast] = useState(null)

      const [monitorTab, setMonitorTab] = useState('ports')
      const [monitorSearch, setMonitorSearch] = useState('')
      const [monitorNotice, setMonitorNotice] = useState(null)
      const [nowMs, setNowMs] = useState(() => Date.now())
      const [portScanData, setPortScanData] = useState({ ports: [], summary: { total: 0, conflictCount: 0, managedCount: 0, idleCount: 0 }, scannedAt: '' })
      const [portScanLoading, setPortScanLoading] = useState(false)
      const [portRefreshNonce, setPortRefreshNonce] = useState(0)
      const [pendingKillPort, setPendingKillPort] = useState(null)
      const [killPortBusy, setKillPortBusy] = useState(false)
      const [pendingRemoveFolder, setPendingRemoveFolder] = useState(null)
      const [liveAnnouncement, setLiveAnnouncement] = useState('')
      const [monitorId] = useState(() => 'f10-monitor-' + ++nextMonitorId)

      const panelRef = useRef(null)
      const consoleRef = useRef(null)
      const codeViewRef = useRef(null)
      const codeFindInputRef = useRef(null)
      const envBodyRef = useRef(null)
      const killDialogRef = useRef(null)
      const removeFolderDialogRef = useRef(null)
      const monitorDialogRef = useRef(null)
      const lastPortRefresh = useRef(0)
      const monTabRefs = useRef({})
      const lastPausedKeyRef = useRef('')
      const lastAutoSwitchPauseRef = useRef('')
      const manualDetachedRef = useRef(new Map())
      const autoAttachAttemptRef = useRef(new Map())
      const autoAttachingRef = useRef(false)
      const inspectCacheRef = useRef(new Map())
      const hoverTimerRef = useRef(null)
      const hoverCloseTimerRef = useRef(null)
      const hoverAnchorElRef = useRef(null)
      const forceRefreshRef = useRef(false)
      const pollLogs = useRef({})
      const toastTimerRef = useRef(null)
      const prevAppStatusMapRef = useRef(new Map())
      const appStatusInitRef = useRef(false)

      useEffect(() => {
        if (typeof document === 'undefined') return
        const syncTheme = () => {
          const next = prefersDarkTheme(panelRef.current)
          setDarkTheme(prev => (prev === next ? prev : next))
        }
        syncTheme()
        const mql = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : null
        mql?.addEventListener?.('change', syncTheme)
        const observer = typeof MutationObserver !== 'undefined' ? new MutationObserver(syncTheme) : null
        if (observer) {
          const targets = new Set([document.documentElement, document.body, panelRef.current?.parentElement].filter(Boolean))
          for (const target of targets) {
            observer.observe(target, {
              attributes: true,
              attributeFilter: ['class', 'data-theme', 'data-color-mode', 'style'],
            })
          }
        }
        return () => {
          mql?.removeEventListener?.('change', syncTheme)
          observer?.disconnect()
        }
      }, [])

      useEffect(() => {
        let timer
        const controller = new AbortController()
        const sameProject = data && (!selected || data.selected === selected)
        pollLogs.current = sameProject ? { runtime: data.runtime, frontendRuntime: data.frontendRuntime } : {}
        async function getState() {
          const force = forceRefreshRef.current
          forceRefreshRef.current = false
          const previous = pollLogs.current
          try {
            const query = new URLSearchParams({ session: sessionId, workspace, project: selected })
            query.set('logCursor', previous.runtime?.logCursor || '')
            query.set('frontendLogCursor', previous.frontendRuntime?.logCursor || '')
            if (force) query.set('refresh', '1')
            const view = await json('/state?' + query, { signal: controller.signal })
            if (!controller.signal.aborted && previous === pollLogs.current) {
              const runtime = mergeLogPage(previous.runtime, view.runtime)
              const frontendRuntime = mergeLogPage(previous.frontendRuntime, view.frontendRuntime)
              pollLogs.current = { runtime, frontendRuntime }
              const nextView = { ...view, runtime, frontendRuntime, loadedWorkspace: workspace }
              if (!sessionId) lastWorkspaceView = nextView
              setData(nextView)
              setConnectionError('')
            }
          } catch (error) {
            if (!controller.signal.aborted) setConnectionError(error.message)
          } finally {
            if (!controller.signal.aborted) timer = setTimeout(getState, 1100)
          }
        }
        void getState()
        return () => {
          controller.abort()
          clearTimeout(timer)
        }
      }, [sessionId, workspace, selected, refreshNonce])

      const envSummary = data?.envSummary || null
      const globalDefaultDebugPort = envSummary?.defaultDebugPort || 5005
      const projects = data?.projects || []
      const serverFolders = data?.folders || []
      const hiddenFolders = data?.hiddenFolders || []
      const hiddenApps = data?.hiddenApps || []
      const hiddenTotal = hiddenFolders.length + hiddenApps.length
      const activeRuns = data?.activeRuns || []

      const projectByDir = useMemo(() => {
        const map = new Map()
        for (const p of projects) map.set(p.directory, p)
        return map
      }, [projects])

      const assembledFolders = useMemo(() => {
        if (serverFolders.length > 0) {
          return serverFolders.map(f => ({
            ...f,
            apps: (f.appDirs || []).map(dir => projectByDir.get(dir)).filter(Boolean),
          })).filter(f => f.apps.length > 0)
        }
        const map = new Map()
        for (const item of projects) {
          const gPath = item.groupPath || item.workspaceRoot || item.directory
          const key = normKey(gPath)
          let entry = map.get(key)
          if (!entry) {
            entry = {
              id: gPath,
              name: item.groupName || item.workspaceTitle || item.name,
              path: gPath,
              source: item.folderSource || 'scanned',
              apps: [],
              activeCount: 0,
              events: [],
            }
            map.set(key, entry)
          }
          entry.apps.push(item)
          if (item.runtime?.active) entry.activeCount++
        }
        return [...map.values()]
      }, [serverFolders, projects, projectByDir])

      // 确定当前文件夹和当前应用（处理刷新/清理后的回退）
      const activeFolderObj = useMemo(() => {
        if (!assembledFolders.length) return null
        if (selectedFolder) {
          const hit = assembledFolders.find(f => normKey(f.path) === normKey(selectedFolder))
          if (hit) return hit
        }
        if (selected) {
          const hitByApp = assembledFolders.find(f => f.apps.some(a => a.directory === selected))
          if (hitByApp) return hitByApp
        }
        return assembledFolders[0]
      }, [assembledFolders, selectedFolder, selected])

      const project = useMemo(() => {
        if (!projects.length) return null
        if (selected && projectByDir.has(selected)) return projectByDir.get(selected)
        return activeFolderObj?.apps?.[0] || projects[0]
      }, [projects, projectByDir, selected, activeFolderObj])

      const effectiveViewMode = useMemo(() => {
        if (!activeFolderObj) return 'empty'
        if (viewMode === 'folder') return 'folder'
        return project ? 'app' : 'empty'
      }, [viewMode, activeFolderObj, project])

      const runtime = project
        ? (project.directory === data?.selected ? data?.runtime : project.runtime) || { status: 'idle', active: false, logs: [] }
        : null
      const appStatus = runtime?.status || 'idle'
      const appActive = Boolean(runtime?.active)
      const startupEdits = startupDraft?.directory === project?.directory ? startupDraft?.edits : null
      const mavenProfile = appActive ? (runtime?.selectedProfile ?? runtime?.profile ?? '') : profile
      const profileTopologies = project?.maven?.profileTopologies
      const mavenTopology = profileTopologies && Object.hasOwn(profileTopologies, mavenProfile)
        ? profileTopologies[mavenProfile] : project?.maven
      const f9Modules = mavenTopology?.relatedModules || []
      const pendingF9BuildMode = project?.framework === 'f9' ? (pendingF9BuildModes[project.directory] || '') : ''
      const f9BuildMode = pendingF9BuildMode || (project?.framework === 'f9' && runtime?.compiling ? (runtime?.compileState?.mode || 'sync') : '')
      const f9Building = Boolean(f9BuildMode)

      useEffect(() => {
        if (!mavenMenuFor || mavenMenuFor !== project?.directory) return
        mavenActionsRef.current?.querySelector('[role="menuitem"]')?.focus()
        const outside = event => {
          if (!mavenActionsRef.current?.contains(event.target)) setMavenMenuFor('')
        }
        const escape = event => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          setMavenMenuFor('')
          mavenButtonRef.current?.focus()
        }
        window.addEventListener?.('pointerdown', outside)
        window.addEventListener?.('keydown', escape)
        return () => {
          window.removeEventListener?.('pointerdown', outside)
          window.removeEventListener?.('keydown', escape)
        }
      }, [mavenMenuFor, project?.directory])
      const isFeProject = project?.framework === 'frontend'
      const serverDebugSummary = !restoredView && project?.directory === data?.selected ? data?.debugSummary : null
      const effectiveDebugSummary = debugState
        ? {
            connected: debugState.connected,
            attaching: debugState.attaching,
            paused: debugState.paused,
            breakpointCount: (debugState.breakpoints || []).length,
            location: debugState.location,
          }
        : serverDebugSummary
      const pendingSelection = Boolean(effectiveViewMode === 'app' && selected && project && selected !== project.directory)

      const logs = runtime?.logs || []
      const currentLogView = isFeProject ? 'all' : logView
      const filterErrors = currentLogView !== 'gc' && errorsOnly
      const filterText = search.trim().toLowerCase()
      const { lines: visibleLogs, lastIndex } = useMemo(() => filterLogs(logs, currentLogView, filterErrors, filterText),
        [logs, currentLogView, filterErrors, filterText])
      // readLogs 的游标为「日志流 ID:累计行数」。缓存淘汰旧行时，最后一条可见日志的序号不变。
      const logEnd = Number(runtime?.logCursor?.split(':').at(-1))
      const visibleEnd = Number.isFinite(logEnd) ? logEnd - logs.length + lastIndex : lastIndex

      useEffect(() => {
        if (follow && visibleLogs.length && consoleRef.current) consoleRef.current.scrollTop = consoleRef.current.scrollHeight
      }, [visibleEnd, visibleLogs.at(-1), follow, filterText, filterErrors, currentLogView, activeTab, effectiveViewMode, project?.directory])

      function resolveProjectDebugPref(projectDir, defaultPort = globalDefaultDebugPort) {
        const p = readPrefs().projectPrefs?.[projectDir] || {}
        const portNum = Number(p.debugPort)
        const validSaved = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : null
        const locked = Boolean(
          validSaved && (p.customDebugPort === true || (p.customDebugPort === undefined && validSaved !== defaultPort)),
        )
        return {
          debugEnabled: p.debugEnabled !== undefined ? Boolean(p.debugEnabled) : true,
          locked,
          preferredPort: locked ? validSaved : defaultPort,
        }
      }

      function resolveProjectFrontendPref(projectDir, discoveredPort = null) {
        const p = readPrefs().projectPrefs?.[projectDir] || {}
        const portNum = Number(p.frontendPort)
        const validSaved = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : null
        const disc = Number.isInteger(Number(discoveredPort)) && Number(discoveredPort) >= 1 && Number(discoveredPort) <= 65535
          ? Number(discoveredPort) : null
        const locked = Boolean(
          validSaved && (p.customFrontendPort === true || (p.customFrontendPort === undefined && (!disc || validSaved !== disc))),
        )
        const mismatch = Boolean(locked && disc && validSaved !== disc)
        return {
          locked,
          preferredPort: locked ? validSaved : disc,
          savedPort: locked ? validSaved : null,
          discoveredPort: disc,
          mismatch,
        }
      }

      function resetFrontendPortOverride(targetProject) {
        if (!targetProject) return
        saveProjectPref(targetProject.directory, { frontendPort: '', customFrontendPort: false })
        if (project?.directory === targetProject.directory) {
          setFrontendPortInput(targetProject.port ? String(targetProject.port) : '')
        }
        setPrefsRevision(n => n + 1)
      }

      useEffect(() => {
        if (!project) return
        const prefs = readPrefs().projectPrefs?.[project.directory] || {}
        const dbgPref = resolveProjectDebugPref(project.directory, globalDefaultDebugPort)
        const fePref = resolveProjectFrontendPref(project.directory, project.port)
        setDebugEnabledInput(dbgPref.debugEnabled)
        setDebugPortInput(dbgPref.locked ? String(dbgPref.preferredPort) : '')
        setFrontendPortInput(fePref.preferredPort ? String(fePref.preferredPort) : '')
        setCustomVisitInput(prefs.customVisitPath || '')
        setDebugState(null)
        setDebugError('')
        setOpenSource(null)
        setSourceFiles({ files: [], truncated: false, rootCount: 0 })
        setSourceTree({ rootCount: 0, modules: [], packagesByModule: {}, legacyFallback: false })
        setSourceTreeExp({ modules: {}, pkgs: {} })
        setSourceTreeLoadingMod('')
        setSourceFilesProject('')
        setCodeSearchOpen(false)
        setCodeSearchQuery('')
        setCodeMatchIdx(0)
        setDbgBottomOpen(false)
        setEvalResult(null)
        setHoverInspect(null)
        setExpandedLocals({})
        inspectCacheRef.current.clear()
        lastPausedKeyRef.current = ''
        if (project.framework === 'frontend' && activeTab === 'debug') {
          setActiveTab('logs')
        }
        if (project.framework === 'f9') {
          const f9Prefs = readF9Prefs(project.directory, project)
          setProfile(project.profiles?.includes(prefs.startupProfile) ? prefs.startupProfile : '')
          setSyncModulesInput(f9Prefs.syncModules)
          setModuleSyncModeInput(f9Prefs.moduleSyncMode)
          setJrebelInput(f9Prefs.jrebel)
          setJavaHomeInput(f9Prefs.javaHome)
          setMavenBinInput(f9Prefs.mavenBin)
          setMavenSettingsInput(f9Prefs.mavenSettings)
          setJvmMemoryForm({ ...readF9MemoryForm(f9Prefs.jvmMemoryOptions), directory: project.directory })
          setJrebelJarInput(f9Prefs.jrebelJar)
        }
        const serverFiles = data?.configFilesMap?.[project.framework]
        if (Array.isArray(serverFiles) && serverFiles.length > 0 && !serverFiles.some(f => f.id === rawFileId)) {
          setRawFileId(project.framework === 'frontend' ? (project.web?.viteConfigFile || serverFiles[0].id) : serverFiles[0].id)
        }
      }, [project?.directory, project?.framework, project?.port, project?.web?.viteConfigFile, globalDefaultDebugPort])

      useEffect(() => {
        if (activeTab !== 'config' || !project || configProject !== project.directory
          || focusJvmMemoryRef.current !== project.directory || !jvmMemoryModeRef.current) return
        focusJvmMemoryRef.current = ''
        jvmMemoryModeRef.current.focus()
      }, [activeTab, project?.directory, configProject, configDraft])

      useEffect(() => {
        if (sessionId) return
        writePrefs({
          workspace,
          viewMode,
          selectedFolder: activeFolderObj?.path || selectedFolder,
          selected: selected || project?.directory || '',
          debugKeymap,
        })
      }, [sessionId, workspace, viewMode, activeFolderObj?.path, selectedFolder, selected, project?.directory, debugKeymap])

      const systemMetrics = data?.systemMetrics || null
      const hasStartingTask = useMemo(
        () => projects.some(p => {
          const st = p.runtime?.status
          return st === 'starting' || st === 'waiting-debugger'
        }),
        [projects],
      )

      useEffect(() => {
        if (!hasStartingTask) return
        setNowMs(Date.now())
        const id = setInterval(() => setNowMs(Date.now()), 1000)
        return () => clearInterval(id)
      }, [hasStartingTask])

      function announceLive(msg) {
        setLiveAnnouncement('')
        setTimeout(() => setLiveAnnouncement(msg), 25)
      }

      async function loadPortScan(force = false, signal = undefined) {
        setPortScanLoading(true)
        try {
          const query = new URLSearchParams({ session: sessionId, workspace })
          if (force) query.set('refresh', '1')
          const res = await json('/system/ports?' + query, { signal })
          if (!signal?.aborted && res) {
            setPortScanData(res)
          }
          return res
        } catch {
          return null
        } finally {
          if (!signal?.aborted) setPortScanLoading(false)
        }
      }

      const monitorModalOpen = modalMode === 'monitor'
      const shouldScanPorts = Boolean(!restoredView && data?.projects?.length) || monitorModalOpen

      useEffect(() => {
        if (!shouldScanPorts) return
        let timer
        const controller = new AbortController()
        let forceScan = monitorModalOpen || portRefreshNonce !== lastPortRefresh.current
        lastPortRefresh.current = portRefreshNonce
        async function pollPorts() {
          await loadPortScan(forceScan, controller.signal)
          forceScan = false
          if (!controller.signal.aborted && monitorModalOpen) {
            timer = setTimeout(pollPorts, 6000)
          }
        }
        void pollPorts()
        return () => {
          controller.abort()
          clearTimeout(timer)
        }
      }, [sessionId, workspace, monitorModalOpen, portRefreshNonce, shouldScanPorts])

      useEffect(() => {
        const dialog = monitorDialogRef.current
        if (monitorModalOpen && dialog && !dialog.open) dialog.showModal()
      }, [monitorModalOpen])

      useEffect(() => {
        if (!modalMode || modalMode === 'monitor' || pendingKillPort || pendingRemoveFolder) return
        const onKeyDown = event => {
          if (event.key === 'Escape') {
            event.preventDefault()
            setModalMode('')
          }
        }
        window.addEventListener?.('keydown', onKeyDown)
        return () => window.removeEventListener?.('keydown', onKeyDown)
      }, [modalMode, pendingKillPort, pendingRemoveFolder])

      useEffect(() => {
        const dlg = killDialogRef.current
        if (!dlg) return
        if (pendingKillPort && !dlg.open) {
          dlg.showModal()
        }
      }, [pendingKillPort])

      useEffect(() => {
        const dlg = removeFolderDialogRef.current
        if (!dlg) return
        if (pendingRemoveFolder && !dlg.open) {
          dlg.showModal()
        }
      }, [pendingRemoveFolder])

      const allScannedPorts = portScanData?.ports || []
      const conflictPorts = allScannedPorts.filter(p => p.state === 'conflict')
      const usedPorts = allScannedPorts.filter(p => p.state === 'managed' || p.state === 'managed_debug')
      const idlePorts = allScannedPorts.filter(p => p.state === 'idle')
      const activeOrFailed = projects.filter(p => p.runtime?.active || p.runtime?.status === 'failed')
      const activeServiceCount = activeOrFailed.filter(p => p.runtime?.active).length
      const failedServiceCount = activeOrFailed.length - activeServiceCount

      const cpuPct = Math.max(0, Math.min(100, Number(systemMetrics?.cpuPercent ?? 0)))
      const memPct = Math.max(0, Math.min(100, Number(systemMetrics?.memPercent ?? 0)))
      const cpuTone = cpuPct >= 90 ? 'bad' : cpuPct >= 80 ? 'warn' : 'ok'
      const memTone = memPct >= 95 ? 'bad' : memPct >= 85 ? 'warn' : 'ok'
      const cpuDetail = systemMetrics?.cpuCores ? `${systemMetrics.cpuCores} 核` : ''
      const memUsedLabel = formatMemGb(systemMetrics?.memUsedBytes)
      const memTotalLabel = formatMemGb(systemMetrics?.memTotalBytes)
      const memDetail = memUsedLabel && memTotalLabel ? `${memUsedLabel} / ${memTotalLabel}` : ''
      const resourceSummaryTitle = `本机资源：CPU ${cpuPct}%${cpuDetail ? ` (${cpuDetail})` : ''} · 内存 ${memPct}%${memDetail ? ` (${memDetail})` : ''}`

      function openMonitorModal(preferredTab = '') {
        const nextTab = preferredTab
          || (conflictPorts.length ? 'ports' : (activeOrFailed.length ? 'active' : 'ports'))
        setMonitorNotice(null)
        setMonitorSearch('')
        setMonitorTab(nextTab)
        setModalMode('monitor')
      }

      function closeMonitorModal() {
        monitorDialogRef.current?.close()
        setModalMode('')
      }

      const conflictByPort = useMemo(() => {
        const map = new Map()
        for (const item of allScannedPorts) {
          if (item.state === 'conflict') map.set(item.port, item)
        }
        return map
      }, [portScanData])

      function hasProjectIssue(item) {
        if (!item) return false
        const rt = item.runtime
        if (rt?.status === 'failed') return true
        if (!rt?.active && item.port && conflictByPort.has(item.port)) return true
        if (item.framework === 'frontend') {
          if (!item.web?.depsInstalled || rt?.missingDeps) return true
          if (item.web?.proxyMismatch && item.web?.matchedBackendPort) return true
        }
        return false
      }

      async function confirmKillExternalPort(item) {
        if (!item || killPortBusy) return
        setKillPortBusy(true)
        try {
          const res = await json('/system/kill-port', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({ pid: item.conflictPid, port: item.port }),
          })
          await loadPortScan(true)
          if (res?.killed) {
            const msg = `已结束外部进程 ${res.processName || 'PID ' + item.conflictPid} 并释放端口 :${item.port}`
            announceLive(msg)
            setMonitorNotice({ type: 'ok', text: msg })
            showToast({ type: 'ok', title: `端口 :${item.port} 已释放`, message: msg })
          } else {
            const msg = res?.message || `端口 :${item.port} 已空闲`
            announceLive(msg)
            setMonitorNotice({ type: 'info', text: msg })
            showToast({ type: 'info', title: `端口 :${item.port} 已空闲`, message: msg })
          }
        } catch (error) {
          setMonitorNotice({ type: 'error', text: error.message })
          setActionError(error.message)
        } finally {
          setKillPortBusy(false)
        }
      }

      function showToast(nextToast, durationMs = 6000) {
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
        setToast(nextToast)
        toastTimerRef.current = setTimeout(() => setToast(null), durationMs)
      }

      useEffect(() => {
        if (!projects.length) return
        const prevMap = prevAppStatusMapRef.current
        const nextMap = new Map()
        for (const item of projects) {
          const st = (item.directory === data?.selected && data?.runtime ? data.runtime.status : item.runtime?.status) || 'idle'
          nextMap.set(item.directory, st)
        }
        if (!appStatusInitRef.current) {
          appStatusInitRef.current = true
          prevAppStatusMapRef.current = nextMap
          return
        }
        for (const item of projects) {
          const rt = (item.directory === data?.selected && data?.runtime ? data.runtime : item.runtime) || {}
          const curStatus = rt.status || 'idle'
          const prevStatus = prevMap.get(item.directory)
          if (prevStatus === 'starting' || prevStatus === 'waiting-debugger') {
            if (curStatus === 'running') {
              const durMs = getRunElapsedMs(rt, Date.now())
              const durText = formatDurationLabel(durMs)
              const prevMs = rt.previousTiming?.lastDurationMs
              let diffText = ''
              if (typeof durMs === 'number' && typeof prevMs === 'number') {
                const diff = durMs - prevMs
                if (Math.abs(diff) >= 1000) {
                  diffText = diff < 0 ? `（比上次快 ${formatDurationLabel(-diff)}）` : `（比上次慢 ${formatDurationLabel(diff)}）`
                }
              }
              const customPath = readPrefs().projectPrefs?.[item.directory]?.customVisitPath || ''
              const visitUrl = resolveEffectiveUrl(item, rt, customPath)
              const msg = `${durText ? `启动耗时 ${durText}` : '服务已就绪'}${diffText}`
              announceLive(`${item.name} 启动成功，${msg}`)
              showToast({
                type: 'ok',
                title: `${item.name} 启动成功`,
                message: msg,
                actionUrl: visitUrl || '',
                onFocusApp: () => selectApp(item, 'logs'),
                focusLabel: '查看应用',
              }, 8000)
            } else if (curStatus === 'failed') {
              const msg = rt.error || '启动异常退出，请查看运行日志排查'
              announceLive(`${item.name} 启动失败：${msg}`)
              showToast({
                type: 'error',
                title: `${item.name} 启动失败`,
                message: msg,
                onFocusApp: () => selectApp(item, 'logs'),
                focusLabel: '查看日志',
              }, 8000)
            }
          }
        }
        prevAppStatusMapRef.current = nextMap
      }, [projects, data?.selected, data?.runtime])

      function saveProjectPref(projectDir, patch) {
        const prefs = readPrefs()
        const current = prefs.projectPrefs || {}
        writePrefs({
          projectPrefs: {
            ...current,
            [projectDir]: { ...(current[projectDir] || {}), ...patch },
          },
        })
      }

      function saveF9Prefs(projectDir, patch, saveAsDefaults = false) {
        const prefs = readPrefs()
        const current = prefs.projectPrefs || {}
        const next = {
          projectPrefs: {
            ...current,
            [projectDir]: { ...(current[projectDir] || {}), ...patch },
          },
        }
        if (saveAsDefaults) {
          const { javaHome, mavenBin, mavenSettings, jrebelJar } = patch
          const defPatch = {}
          if (javaHome !== undefined) defPatch.javaHome = javaHome
          if (mavenBin !== undefined) defPatch.mavenBin = mavenBin
          if (mavenSettings !== undefined) defPatch.mavenSettings = mavenSettings
          if (jrebelJar !== undefined) defPatch.jrebelJar = jrebelJar
          if (Object.keys(defPatch).length) {
            next.f9Defaults = { ...(prefs.f9Defaults || {}), ...defPatch }
          }
        }
        writePrefs(next)
      }

      function getCustomVisitPath(projectDir) {
        if (project && project.directory === projectDir && activeTab === 'config') {
          return customVisitInput
        }
        return readPrefs().projectPrefs?.[projectDir]?.customVisitPath || ''
      }

      function findSiblingFrontendWithVar(backendProj) {
        if (!backendProj || backendProj.framework === 'frontend') return null
        const gKey = normKey(backendProj.groupPath)
        return projects.find(p => p.framework === 'frontend' && normKey(p.groupPath) === gKey && p.web?.hasBackendUrlVar) || null
      }

      function findSiblingBackendForFrontend(feProj) {
        if (!feProj || feProj.framework !== 'frontend') return null
        const gKey = normKey(feProj.groupPath)
        const backends = projects.filter(p => p.framework !== 'frontend' && normKey(p.groupPath) === gKey && p.port)
        if (backends.length === 1) return backends[0]
        if (backends.length > 1 && feProj.web?.matchedBackendPort) {
          return backends.find(b => b.port === feProj.web.matchedBackendPort) || backends[0]
        }
        return backends[0] || null
      }

      function pairCandidates(apps) {
        const frontends = apps.filter(app => app.framework === 'frontend' && app.f10Frontend?.primary !== false)
        const primary = frontends.filter(app => app.f10Frontend?.primary)
        return primary.length ? primary : frontends
      }

      function findPairedFrontendForF10(f10Proj) {
        if (!f10Proj || f10Proj.framework !== 'f10') return null
        const gKey = normKey(f10Proj.groupPath)
        const frontends = pairCandidates(projects.filter(p => normKey(p.groupPath) === gKey))
        if (frontends.length === 1) return frontends[0]
        if (frontends.length > 1 && f10Proj.port) {
          const matched = frontends.filter(fe => fe.web?.matchedBackendPort === f10Proj.port)
          if (matched.length === 1) return matched[0]
        }
        return null
      }

      function resolveF10FrontendPair(folderApps) {
        if (!Array.isArray(folderApps) || folderApps.length < 2) return null
        const f10Backends = folderApps.filter(a => a.framework === 'f10')
        const otherBackends = folderApps.filter(a => a.framework !== 'frontend' && a.framework !== 'f10')
        const frontends = pairCandidates(folderApps)
        if (f10Backends.length === 1 && otherBackends.length === 0 && frontends.length === 1) {
          return { backend: f10Backends[0], frontend: frontends[0] }
        }
        return null
      }

      async function loadStructuredConfig(targetProject, force = false) {
        if (!targetProject) return
        if (!force && configProject === targetProject.directory && configData) return
        setConfigLoading(true)
        setConfigNotice(null)
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
          })
          const cfg = await json('/config?' + query)
          setConfigProject(targetProject.directory)
          setConfigData(cfg)
          setConfigDraft(JSON.parse(JSON.stringify(cfg)))
          setConfigDirty(false)
          setStartupDraft(null)
          setStartupFilter('')
          setFlow({})
          if (force && targetProject.framework === 'f9') {
            const saved = readF9Prefs(targetProject.directory)
            setModuleSyncModeInput(saved.moduleSyncMode)
            setJvmMemoryForm(current => current.directory === targetProject.directory
              ? { ...readF9MemoryForm(saved.jvmMemoryOptions), directory: targetProject.directory } : current)
          }
          setDbCheckState(null)
          const sibFe = findSiblingFrontendWithVar(targetProject)
          setSyncFrontendProxy(Boolean(targetProject.frontend?.proxyMismatch || sibFe?.web?.proxyMismatch))
        } catch (error) {
          setConfigNotice({ type: 'error', text: error.message })
        } finally {
          setConfigLoading(false)
        }
      }

      async function loadRawFile(targetProject, fileId, force = false) {
        if (!targetProject || !fileId) return
        if (!force && rawProject === targetProject.directory && rawLoadedFile === fileId) return
        setRawLoading(true)
        setRawNotice(null)
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
            file: fileId,
          })
          const res = await json('/config?' + query)
          setRawProject(targetProject.directory)
          setRawLoadedFile(fileId)
          setRawContent(res.content || '')
          setRawSavedContent(res.content || '')
        } catch (error) {
          setRawNotice({ type: 'error', text: error.message })
        } finally {
          setRawLoading(false)
        }
      }

      async function loadDebugState(targetProject, signal) {
        if (!targetProject || targetProject.framework === 'frontend') return
        const query = new URLSearchParams({
          session: sessionId,
          workspace,
          project: targetProject.directory,
        })
        const res = await json('/debug/state?' + query, { signal })
        if (!signal?.aborted && res?.debug) {
          setDebugState(res.debug)
        }
      }

      async function loadSourceList(targetProject, q = '') {
        if (!targetProject || targetProject.framework === 'frontend') return
        setSourceListLoading(true)
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
          })
          if (q.trim()) query.set('q', q.trim())
          const res = await json('/debug/sources?' + query)
          setSourceFilesProject(targetProject.directory)
          setSourceFiles({
            files: res.files || [],
            truncated: Boolean(res.truncated),
            rootCount: res.rootCount || 0,
          })
        } catch (error) {
          setDebugError(error.message)
        } finally {
          setSourceListLoading(false)
        }
      }

      async function loadModulePackages(targetProject, moduleName, autoExpandPkg = true) {
        if (!targetProject || !moduleName) return null
        setSourceTreeLoadingMod(moduleName)
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
            mode: 'tree',
            module: moduleName,
          })
          const res = await json('/debug/sources?' + query)
          const pkgs = res.packages || []
          setSourceTree(prev => ({
            ...prev,
            packagesByModule: {
              ...prev.packagesByModule,
              [moduleName]: { fileCount: res.fileCount || 0, packages: pkgs },
            },
          }))
          if (autoExpandPkg && pkgs.length > 0) {
            setSourceTreeExp(prev => {
              const nextPkgs = { ...prev.pkgs }
              const autoList = pkgs.length <= 4 ? pkgs : [pkgs[0]]
              for (const p of autoList) {
                const pKey = `${moduleName}::${p.packageName}`
                if (nextPkgs[pKey] === undefined) nextPkgs[pKey] = true
              }
              return { modules: { ...prev.modules, [moduleName]: true }, pkgs: nextPkgs }
            })
          }
          return res
        } catch (error) {
          setDebugError(error.message)
          return null
        } finally {
          setSourceTreeLoadingMod('')
        }
      }

      function buildTreeFromFlatFiles(files = []) {
        const modMap = new Map()
        for (const f of files) {
          const mName = f.moduleName || 'default'
          if (!modMap.has(mName)) modMap.set(mName, new Map())
          const pkgMap = modMap.get(mName)
          const pName = f.packageName || '(default)'
          if (!pkgMap.has(pName)) pkgMap.set(pName, [])
          pkgMap.get(pName).push(f)
        }
        const modules = []
        const packagesByModule = {}
        const expModules = {}
        const expPkgs = {}
        const expandSingle = modMap.size <= 1
        for (const [mName, pkgMap] of modMap.entries()) {
          modules.push({ moduleName: mName, hasFiles: true })
          const pkgs = [...pkgMap.entries()]
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([packageName, list]) => ({
              packageName,
              files: list.slice().sort((a, b) => a.className.localeCompare(b.className)),
            }))
          const fileCount = pkgs.reduce((s, p) => s + p.files.length, 0)
          packagesByModule[mName] = { fileCount, packages: pkgs }
          if (expandSingle) {
            expModules[mName] = true
            for (const p of (pkgs.length <= 4 ? pkgs : pkgs.slice(0, 1))) {
              expPkgs[`${mName}::${p.packageName}`] = true
            }
          }
        }
        return { modules, packagesByModule, expModules, expPkgs }
      }

      async function loadSourceTree(targetProject) {
        if (!targetProject || targetProject.framework === 'frontend') return
        setSourceListLoading(true)
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
            mode: 'tree',
          })
          const res = await json('/debug/sources?' + query)
          setSourceFilesProject(targetProject.directory)

          if (!Array.isArray(res.modules) && Array.isArray(res.files)) {
            const built = buildTreeFromFlatFiles(res.files)
            setSourceTree({
              rootCount: res.rootCount || built.modules.length,
              modules: built.modules,
              packagesByModule: built.packagesByModule,
              legacyFallback: Boolean(res.truncated),
            })
            setSourceTreeExp({ modules: built.expModules, pkgs: built.expPkgs })
            return
          }

          const sortedModules = (Array.isArray(res.modules) ? res.modules : []).slice().sort((a, b) => {
            if (Boolean(a.hasFiles) === Boolean(b.hasFiles)) return 0
            return a.hasFiles ? -1 : 1
          })
          const nonEmptyCount = sortedModules.filter(m => m.hasFiles).length
          const packagesByModule = {}
          const expModules = {}
          const expPkgs = {}
          if (res.initialModule?.moduleName) {
            const mName = res.initialModule.moduleName
            const pkgs = res.initialModule.packages || []
            packagesByModule[mName] = { fileCount: res.initialModule.fileCount || 0, packages: pkgs }
            if (nonEmptyCount <= 1) {
              expModules[mName] = true
              const autoList = pkgs.length <= 4 ? pkgs : pkgs.slice(0, 1)
              for (const p of autoList) expPkgs[`${mName}::${p.packageName}`] = true
            }
          }
          const activeMod = (openSource && !openSource.notFound && openSource.moduleName)
            || (debugState?.breakpoints || []).find(bp => bp.moduleName)?.moduleName
            || ''
          if (nonEmptyCount > 1 && activeMod) {
            expModules[activeMod] = true
            if (openSource && !openSource.notFound && openSource.moduleName === activeMod && openSource.packageName !== undefined) {
              expPkgs[`${activeMod}::${openSource.packageName || '(default)'}`] = true
            }
          }
          setSourceTree({
            rootCount: res.rootCount || 0,
            modules: sortedModules,
            packagesByModule,
            legacyFallback: false,
          })
          setSourceTreeExp({ modules: expModules, pkgs: expPkgs })
          if (nonEmptyCount > 1 && activeMod && !packagesByModule[activeMod]) {
            void loadModulePackages(targetProject, activeMod, true)
          }
        } catch (error) {
          setDebugError(error.message)
        } finally {
          setSourceListLoading(false)
        }
      }

      function applyOpenedSource(targetProject, res, scrollLine = 0) {
        setOpenSource(res)
        setCodeMatchIdx(0)
        if (scrollLine > 0) {
          setTimeout(() => {
            const el = codeViewRef.current?.querySelector(`[data-line="${scrollLine}"]`)
            if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' })
          }, 40)
        }
        if (res && !res.notFound && res.moduleName) {
          const mName = res.moduleName
          const pkgKey = `${mName}::${res.packageName || '(default)'}`
          setSourceTreeExp(prev => ({
            modules: { ...prev.modules, [mName]: true },
            pkgs: { ...prev.pkgs, [pkgKey]: true },
          }))
          if (!sourceTree.packagesByModule[mName]) {
            void loadModulePackages(targetProject, mName, false)
          }
        }
      }

      async function openSourceFile(targetProject, moduleName, relativePath, scrollLine = 0) {
        if (!targetProject || !relativePath) return
        setSourceLoading(true)
        setDebugError('')
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
            file: relativePath,
          })
          if (moduleName) query.set('module', moduleName)
          const res = await json('/debug/sources?' + query)
          applyOpenedSource(targetProject, res, scrollLine)
        } catch (error) {
          setDebugError(error.message)
        } finally {
          setSourceLoading(false)
        }
      }

      async function openSourceLocation(targetProject, fqcn, fileHint = '', scrollLine = 0) {
        if (!targetProject || (!fqcn && !fileHint)) return
        setSourceLoading(true)
        setDebugError('')
        try {
          const query = new URLSearchParams({
            session: sessionId,
            workspace,
            project: targetProject.directory,
            fqcn: fqcn || '',
          })
          if (fileHint) query.set('file', fileHint)
          const res = await json('/debug/sources?' + query)
          if (res?.notFound) {
            setOpenSource(res)
            return
          }
          applyOpenedSource(targetProject, res, scrollLine)
        } catch (error) {
          setDebugError(error.message)
        } finally {
          setSourceLoading(false)
        }
      }

      async function debugAct(action, extra = {}) {
        if (!project || project.framework === 'frontend' || debugBusy) return
        setDebugBusy(true)
        setDebugError('')
        try {
          const payload = {
            action,
            session: sessionId,
            workspace,
            project: project.directory,
            ...extra,
          }
          if (project.framework === 'f9' && javaHomeInput.trim() && !payload.javaHome) {
            payload.javaHome = javaHomeInput.trim()
          }
          const res = await json('/debug/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify(payload),
          })
          if (res?.debug) setDebugState(res.debug)
          if (action === 'eval') {
            setEvalResult({ expr: res.expr, result: res.result })
          } else if (action === 'thread-dump') {
            setInspectorLogTab('dump')
            showToast({ type: 'ok', title: '线程快照已采集', message: '已在右侧检验面板展示 jstack 输出。' })
          }
          return res
        } catch (error) {
          setDebugError(error.message)
        } finally {
          setDebugBusy(false)
        }
      }

      function toggleLineBreakpoint(lineNumber) {
        if (!openSource || openSource.notFound || !openSource.fqcn) return
        const existing = (debugState?.breakpoints || []).find(
          bp => bp.className === openSource.fqcn && bp.line === lineNumber,
        )
        if (existing) {
          void debugAct('remove-breakpoint', { id: existing.id, className: existing.className, line: existing.line })
        } else {
          void debugAct('set-breakpoint', {
            className: openSource.fqcn,
            line: lineNumber,
            moduleName: openSource.moduleName || '',
            relativePath: openSource.relativePath || '',
          })
        }
      }

      async function fetchInspectResult(expr) {
        const cleanExpr = String(expr || '').trim()
        if (!cleanExpr || !project) return { expr: cleanExpr, error: '无效表达式', fields: [] }
        if (inspectCacheRef.current.has(cleanExpr)) {
          return inspectCacheRef.current.get(cleanExpr)
        }
        const payload = {
          action: 'inspect',
          session: sessionId,
          workspace,
          project: project.directory,
          expr: cleanExpr,
        }
        if (project.framework === 'f9' && javaHomeInput.trim()) {
          payload.javaHome = javaHomeInput.trim()
        }
        const res = await json('/debug/action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
          body: JSON.stringify(payload),
        })
        const entry = {
          expr: res?.expr || cleanExpr,
          value: res?.value || '',
          summary: res?.summary || res?.value || '',
          fields: Array.isArray(res?.fields) ? res.fields : [],
          truncated: Boolean(res?.truncated),
          error: res?.error || '',
        }
        inspectCacheRef.current.set(cleanExpr, entry)
        return entry
      }

      function computeInspectPos(rect) {
        const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1200
        const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800
        const x = Math.max(12, Math.min(rect?.left ?? 80, vw - 436))
        const spaceBelow = vh - (rect?.bottom ?? 120)
        const y = spaceBelow >= 230
          ? Math.max(12, (rect?.bottom ?? 120) + 6)
          : Math.max(12, (rect?.top ?? 240) - 226)
        return { x, y }
      }

      async function openInspectPopup(expr, rect, { silentOnError = false, history = [] } = {}) {
        const cleanExpr = String(expr || '').trim()
        if (!cleanExpr || !debugState?.paused) return
        const { x, y } = computeInspectPos(rect)
        const localMatch = (debugState?.locals || []).find(v => v.name === cleanExpr)
        if (localMatch && !isObjectRefValue(localMatch.value)) {
          setHoverInspect({
            expr: cleanExpr,
            history,
            x,
            y,
            loading: false,
            value: localMatch.value,
            summary: localMatch.value,
            fields: [],
            truncated: false,
            error: '',
          })
          return
        }
        const cached = inspectCacheRef.current.get(cleanExpr)
        if (cached) {
          if (cached.error && silentOnError && !localMatch) return
          setHoverInspect({ ...cached, history, x, y, loading: false })
          return
        }
        setHoverInspect({
          expr: cleanExpr,
          history,
          x,
          y,
          loading: true,
          value: localMatch?.value || '',
          summary: localMatch?.value || '',
          fields: [],
          truncated: false,
          error: '',
        })
        try {
          const entry = await fetchInspectResult(cleanExpr)
          if (entry.error && silentOnError && !localMatch) {
            setHoverInspect(prev => (prev?.expr === cleanExpr ? null : prev))
            return
          }
          setHoverInspect(prev => {
            if (!prev || prev.expr !== cleanExpr) return prev
            return { ...prev, ...entry, loading: false }
          })
        } catch (error) {
          if (silentOnError && !localMatch) {
            setHoverInspect(prev => (prev?.expr === cleanExpr ? null : prev))
          } else {
            setHoverInspect(prev => (prev?.expr === cleanExpr ? { ...prev, loading: false, error: error.message } : prev))
          }
        }
      }

      async function toggleLocalExpand(item) {
        if (!item?.name || !debugState?.paused) return
        const cur = expandedLocals[item.name]
        if (cur?.open) {
          setExpandedLocals(prev => ({ ...prev, [item.name]: { ...prev[item.name], open: false } }))
          return
        }
        if (cur?.fields || cur?.error) {
          setExpandedLocals(prev => ({ ...prev, [item.name]: { ...prev[item.name], open: true } }))
          return
        }
        setExpandedLocals(prev => ({ ...prev, [item.name]: { open: true, loading: true, fields: [], error: '' } }))
        try {
          const entry = await fetchInspectResult(item.name)
          setExpandedLocals(prev => ({
            ...prev,
            [item.name]: { open: true, loading: false, fields: entry.fields || [], value: entry.value, error: entry.error },
          }))
        } catch (error) {
          setExpandedLocals(prev => ({
            ...prev,
            [item.name]: { open: true, loading: false, fields: [], error: error.message },
          }))
        }
      }

      async function copyDebugForAi() {
        if (!project) return
        const st = debugState || {}
        const loc = st.location
        const lines = [
          `# DSH 调试现场`,
          `- 应用: ${project.name} (${frameworkLabels[project.framework] || project.framework})`,
          `- 目录: ${project.directory}`,
          `- 调试状态: ${st.connected ? (st.paused ? '已在断点暂停' : '已挂载运行中') : '未挂载'}`,
          st.thread ? `- 当前线程: ${st.thread}` : '',
          loc ? `- 暂停位置: ${loc.className}.${loc.method || ''} (${loc.sourceFile?.relativePath || ''}:${loc.line})` : '',
          '',
          `## 断点列表 (${(st.breakpoints || []).length})`,
          ...(st.breakpoints || []).map(bp => `- ${bp.className}:${bp.line} (${bp.error || (bp.verified ? 'verified' : bp.deferred ? 'deferred' : 'pending')})`),
          '',
          `## 调用栈 (where)`,
          ...(st.frames || []).map(f => `- [${f.index}] ${f.raw || `${f.className}.${f.method} (${f.file}:${f.line})`}`),
          '',
          `## 局部变量 (locals)`,
          ...(st.locals || []).map(v => `- (${v.group}) ${v.name} = ${v.value}`),
          st.localsWarning ? `- 提示: ${st.localsWarning}` : '',
          evalResult ? `\n## 最近求值\n- ${evalResult.expr} => ${evalResult.result}` : '',
          st.lastThreadDump ? `\n## 最近线程快照 (${st.lastThreadDump.capturedAt || ''})\n\`\`\`\n${String(st.lastThreadDump.output || '').slice(0, 4000)}\n\`\`\`` : '',
        ].filter(x => x !== null && x !== undefined)
        const text = lines.join('\n')
        try {
          await navigator.clipboard.writeText(text)
          showToast({ type: 'ok', title: '调试现场已复制', message: '可直接粘贴到 AI 对话中进行问题定位。' })
        } catch {
          setDebugError('剪贴板写入失败，请手动复制控制台内容')
        }
      }

      const debugRunKey = project && runtime?.active && runtime?.debug && runtime?.debugPort
        ? `${project.directory}:${runtime.startedAtMs || ''}:${runtime.debugPort}`
        : ''

      useEffect(() => {
        if (restoredView || !project || isFeProject || effectiveViewMode !== 'app') return
        if (!runtime?.active || !runtime?.debug || !runtime?.debugPort) return
        if (!(Boolean(runtime.debugAddress) || appStatus === 'running')) return
        if (effectiveDebugSummary?.connected || effectiveDebugSummary?.attaching) return
        if (manualDetachedRef.current.get(project.directory) === debugRunKey) return
        const wantAuto = activeTab === 'debug' || (effectiveDebugSummary?.breakpointCount > 0)
        if (!wantAuto) return
        const attempts = autoAttachAttemptRef.current.get(debugRunKey) || 0
        if (attempts >= 3 || autoAttachingRef.current) return

        let cancelled = false
        let retryTimer = null
        async function tryAutoAttach() {
          if (cancelled || autoAttachingRef.current) return
          autoAttachingRef.current = true
          try {
            const payload = {
              action: 'attach',
              session: sessionId,
              workspace,
              project: project.directory,
              port: runtime.debugPort,
            }
            if (project.framework === 'f9' && javaHomeInput.trim()) {
              payload.javaHome = javaHomeInput.trim()
            }
            const res = await json('/debug/action', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
              body: JSON.stringify(payload),
            })
            if (!cancelled && res?.debug) {
              setDebugState(res.debug)
              setDebugError('')
              autoAttachAttemptRef.current.set(debugRunKey, 0)
            }
          } catch {
            if (!cancelled) {
              const nextAttempts = (autoAttachAttemptRef.current.get(debugRunKey) || 0) + 1
              autoAttachAttemptRef.current.set(debugRunKey, nextAttempts)
              if (nextAttempts < 3) {
                retryTimer = setTimeout(() => { void tryAutoAttach() }, 1500)
              }
            }
          } finally {
            autoAttachingRef.current = false
          }
        }
        const startTimer = setTimeout(() => { void tryAutoAttach() }, 180)
        return () => {
          cancelled = true
          clearTimeout(startTimer)
          clearTimeout(retryTimer)
        }
      }, [
        restoredView,
        project?.directory, isFeProject, effectiveViewMode, activeTab, sessionId, workspace,
        runtime?.active, runtime?.debug, runtime?.debugPort, runtime?.debugAddress, appStatus,
        effectiveDebugSummary?.connected, effectiveDebugSummary?.attaching, effectiveDebugSummary?.breakpointCount,
        debugRunKey,
      ])

      useEffect(() => {
        if (!project || isFeProject || effectiveViewMode !== 'app') return
        if (!effectiveDebugSummary?.paused || !effectiveDebugSummary?.location?.className) {
          if (!effectiveDebugSummary?.paused) lastAutoSwitchPauseRef.current = ''
          return
        }
        const loc = effectiveDebugSummary.location
        const pKey = `${project.directory}:${loc.className}:${loc.line}`
        if (pKey === lastAutoSwitchPauseRef.current) return
        lastAutoSwitchPauseRef.current = pKey
        if (activeTab !== 'debug') setActiveTab('debug')
      }, [
        project?.directory, isFeProject, effectiveViewMode, activeTab,
        effectiveDebugSummary?.paused, effectiveDebugSummary?.location?.className, effectiveDebugSummary?.location?.line,
      ])

      useEffect(() => {
        if (effectiveViewMode !== 'app' || !project) return
        if (activeTab === 'config' && configProject !== project.directory) {
          void loadStructuredConfig(project)
        } else if (activeTab === 'raw' && (rawProject !== project.directory || rawLoadedFile !== rawFileId)) {
          void loadRawFile(project, rawFileId)
        } else if (activeTab === 'debug' && project.framework !== 'frontend') {
          if (sourceFilesProject !== project.directory) {
            if (sourceQuery.trim()) void loadSourceList(project, sourceQuery)
            else void loadSourceTree(project)
          }
        }
      }, [effectiveViewMode, activeTab, project?.directory, rawFileId])

      useEffect(() => {
        if (effectiveViewMode !== 'app' || !project || project.framework === 'frontend' || activeTab !== 'debug') return
        let timer
        const controller = new AbortController()
        async function pollDebug() {
          try {
            await loadDebugState(project, controller.signal)
          } catch {
            // ignore transient polling error
          } finally {
            if (!controller.signal.aborted) timer = setTimeout(pollDebug, 750)
          }
        }
        void pollDebug()
        return () => {
          controller.abort()
          clearTimeout(timer)
        }
      }, [effectiveViewMode, activeTab, project?.directory, project?.framework, sessionId, workspace])

      useEffect(() => {
        if (effectiveViewMode !== 'app' || !project || project.framework === 'frontend' || activeTab !== 'debug') return
        const q = sourceQuery.trim()
        const timer = setTimeout(() => {
          if (q) void loadSourceList(project, q)
          else if (!sourceTree.modules.length || sourceFilesProject !== project.directory) void loadSourceTree(project)
        }, 180)
        return () => clearTimeout(timer)
      }, [sourceQuery])

      useEffect(() => {
        inspectCacheRef.current.clear()
        setHoverInspect(null)
        setExpandedLocals({})
      }, [debugState?.paused, debugState?.location?.className, debugState?.location?.line, debugState?.thread, debugState?.activeFrameIndex])

      useEffect(() => {
        if (!project || project.framework === 'frontend' || !debugState?.paused || !debugState?.location?.className) {
          if (!debugState?.paused) lastPausedKeyRef.current = ''
          return
        }
        const loc = debugState.location
        const key = `${loc.className}:${loc.line}:${debugState.thread}`
        if (key === lastPausedKeyRef.current) return
        lastPausedKeyRef.current = key
        setDbgBottomOpen(true)
        setDbgBottomTab('debug')
        if (loc.sourceFile?.relativePath) {
          void openSourceFile(project, loc.sourceFile.moduleName || '', loc.sourceFile.relativePath, loc.line || 0)
        } else {
          void openSourceLocation(project, loc.className, debugState.frames?.[0]?.file || '', loc.line || 0)
        }
      }, [debugState?.paused, debugState?.location?.className, debugState?.location?.line, debugState?.location?.sourceFile?.relativePath, debugState?.thread, project?.directory])

      const DEBUG_KEYMAPS = {
        idea: { cont: 'F9', next: 'F8', step: 'F7', stepOut: 'Shift+F8', contLabel: 'F9', nextLabel: 'F8', stepLabel: 'F7', stepOutLabel: '⇧F8' },
        eclipse: { cont: 'F8', next: 'F6', step: 'F5', stepOut: 'F7', contLabel: 'F8', nextLabel: 'F6', stepLabel: 'F5', stepOutLabel: 'F7' },
      }
      const km = DEBUG_KEYMAPS[debugKeymap] || DEBUG_KEYMAPS.idea

      useEffect(() => {
        if (effectiveViewMode !== 'app' || !project || project.framework === 'frontend' || activeTab !== 'debug' || modalMode) return
        function onKeyDown(event) {
          if (event.key === 'Escape' && hoverInspect) {
            event.preventDefault()
            setHoverInspect(null)
            return
          }
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
            if (openSource && !openSource.notFound) {
              event.preventDefault()
              setCodeSearchOpen(true)
              setTimeout(() => {
                codeFindInputRef.current?.focus()
                codeFindInputRef.current?.select()
              }, 20)
            }
            return
          }
          const tag = event.target?.tagName
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
          if (!debugState?.paused || debugBusy) return
          if (debugKeymap === 'eclipse') {
            if (event.key === 'F6' && !event.shiftKey) { event.preventDefault(); void debugAct('next') }
            else if (event.key === 'F7' && !event.shiftKey) { event.preventDefault(); void debugAct('step-up') }
            else if (event.key === 'F5' && !event.shiftKey) { event.preventDefault(); void debugAct('step') }
            else if (event.key === 'F8' && !event.shiftKey) { event.preventDefault(); void debugAct('cont') }
          } else {
            if (event.key === 'F8' && !event.shiftKey) { event.preventDefault(); void debugAct('next') }
            else if (event.key === 'F8' && event.shiftKey) { event.preventDefault(); void debugAct('step-up') }
            else if (event.key === 'F7' && !event.shiftKey) { event.preventDefault(); void debugAct('step') }
            else if (event.key === 'F9' && !event.shiftKey) { event.preventDefault(); void debugAct('cont') }
          }
        }
        window.addEventListener?.('keydown', onKeyDown)
        return () => window.removeEventListener?.('keydown', onKeyDown)
      }, [effectiveViewMode, activeTab, project?.directory, project?.framework, modalMode, openSource, debugState?.paused, debugBusy, debugKeymap, Boolean(hoverInspect)])

      function appModules(item) {
        if (item.framework === 'f10') return item.hotload?.includedBuilds || []
        return item.f10Frontend?.modules || []
      }

      const visibleFolderEntries = useMemo(() => {
        const needle = listSearch.trim().toLowerCase()
        return assembledFolders
          .map(folder => {
            const apps = folder.apps.filter(item => {
              const isAct = Boolean(item.runtime?.active)
              if (listFilter === 'active' && !isAct) return false
              if (listFilter === 'issue' && !hasProjectIssue(item)) return false
              if (!needle) return true
              const hay = [
                folder.name,
                item.subPath || '',
                frameworkLabels[item.framework] || item.framework,
                item.displayName || '',
                item.name,
                item.directory,
                item.port ? String(item.port) : '',
                item.dbSummary?.label || '',
                item.web?.packageManager || '',
              ].join(' ').toLowerCase()
              return hay.includes(needle) || appModules(item).some(child => child.name.toLowerCase().includes(needle))
            }).slice().sort((a, b) => {
              const aOrder = a.framework === 'frontend' ? 1 : 0
              const bOrder = b.framework === 'frontend' ? 1 : 0
              if (aOrder !== bOrder) return aOrder - bOrder
              const aAct = a.runtime?.active ? 0 : 1
              const bAct = b.runtime?.active ? 0 : 1
              if (aAct !== bAct) return aAct - bAct
              return `${a.subPath || ''} ${a.name}`.localeCompare(`${b.subPath || ''} ${b.name}`)
            })
            const totalActive = folder.apps.filter(a => a.runtime?.active).length
            return { folder, apps, totalActive }
          })
          .filter(entry => entry.apps.length > 0)
          .sort((a, b) => {
            const aAct = a.totalActive > 0 ? 0 : 1
            const bAct = b.totalActive > 0 ? 0 : 1
            if (aAct !== bAct) return aAct - bAct
            if (a.folder.source !== b.folder.source) return a.folder.source === 'custom' ? -1 : 1
            const aWeight = Math.min(...a.apps.map(x => stateWeight(x.runtime?.status)))
            const bWeight = Math.min(...b.apps.map(x => stateWeight(x.runtime?.status)))
            if (aWeight !== bWeight) return aWeight - bWeight
            return a.folder.name.localeCompare(b.folder.name)
          })
      }, [assembledFolders, listFilter, listSearch, conflictByPort])

      const activeAppCount = projects.filter(item => item.runtime?.active).length
      const issueAppCount = projects.filter(item => hasProjectIssue(item)).length

      function selectFolderView(folderObj) {
        if (!folderObj) return
        setMavenMenuFor('')
        setCleanDialog(null)
        setSelectedFolder(folderObj.path)
        setViewMode('folder')
        if (!folderObj.apps.some(a => a.directory === selected)) {
          setSelected(folderObj.apps[0]?.directory || '')
        }
        setActionError('')
        setMobileListOpen(false)
      }

      function selectApp(appObj, targetTab = null) {
        if (!appObj) return
        setMavenMenuFor('')
        setCleanDialog(null)
        setSelected(appObj.directory)
        setSelectedFolder(appObj.groupPath || activeFolderObj?.path || '')
        setViewMode('app')
        if (targetTab) setActiveTab(targetTab)
        setProfile('')
        setActionError('')
        setConfigNotice(null)
        setRawNotice(null)
        setMobileListOpen(false)
      }

      function triggerRefresh() {
        forceRefreshRef.current = true
        setRefreshNonce(n => n + 1)
      }

      function buildStartActionPayload(action, targetProject, target, opts = {}) {
        const useForm = opts.useForm !== undefined ? Boolean(opts.useForm) : !opts.project
        const payload = {
          action,
          target,
          session: sessionId,
          workspace,
          project: targetProject.directory,
        }
        if (target === 'backend' && (action === 'start' || action === 'debug')) {
          const savedProfile = !useForm && targetProject.framework === 'f9' && readPrefs().projectPrefs?.[targetProject.directory]?.startupProfile
          payload.profile = opts.profile ?? (useForm ? profile : savedProfile && targetProject.profiles?.includes(savedProfile) ? savedProfile : '')
          const dbgPref = resolveProjectDebugPref(targetProject.directory, globalDefaultDebugPort)
          const wantDebug = action === 'debug'
            || (typeof opts.debug === 'boolean' ? opts.debug : (useForm ? debugEnabledInput : dbgPref.debugEnabled))
          payload.debug = Boolean(wantDebug)
          payload.debugSuspend = typeof opts.debugSuspend === 'boolean' ? opts.debugSuspend : (action === 'debug')
          if (payload.debug) {
            const typedPort = useForm && String(debugPortInput || '').trim() ? Number(debugPortInput) : null
            const validTyped = Number.isInteger(typedPort) && typedPort >= 1 && typedPort <= 65535 ? typedPort : null
            const chosenPort = opts.debugPort ?? (useForm ? (validTyped || globalDefaultDebugPort) : dbgPref.preferredPort)
            payload.debugPort = Number(chosenPort)
            payload.autoDebugPort = typeof opts.autoDebugPort === 'boolean'
              ? opts.autoDebugPort
              : (useForm
                ? (!dbgPref.locked && (!validTyped || validTyped === globalDefaultDebugPort))
                : !dbgPref.locked)
          }
          if (!opts.asDependency) saveProjectPref(targetProject.directory, { debugEnabled: payload.debug })
        }
        if (target === 'backend' && action === 'restart') {
          if (typeof opts.debug === 'boolean') payload.debug = opts.debug
          if (typeof opts.debugSuspend === 'boolean') payload.debugSuspend = opts.debugSuspend
          if (typeof opts.debugPort === 'number' && Number.isInteger(opts.debugPort)) payload.debugPort = opts.debugPort
          if (typeof opts.autoDebugPort === 'boolean') payload.autoDebugPort = opts.autoDebugPort
        }
        if (target === 'backend' && targetProject.framework === 'f9'
          && ['start', 'debug', 'restart', 'hot-compile', 'sync-modules', 'clean-modules'].includes(action)) {
          const savedF9Prefs = readF9Prefs(targetProject.directory, targetProject)
          const f9Opts = useForm
            ? {
                syncModules: syncModulesInput,
                jrebel: jrebelInput,
                javaHome: javaHomeInput.trim(),
                mavenBin: mavenBinInput.trim(),
                mavenSettings: mavenSettingsInput.trim(),
                jrebelJar: jrebelJarInput.trim(),
              }
            : savedF9Prefs
          payload.syncModules = f9Opts.syncModules
          if (action !== 'hot-compile') payload.moduleSyncMode = savedF9Prefs.moduleSyncMode
          payload.jrebel = f9Opts.jrebel
          if (f9Opts.javaHome) payload.javaHome = f9Opts.javaHome
          if (f9Opts.mavenBin) payload.mavenBin = f9Opts.mavenBin
          if (f9Opts.mavenSettings) payload.mavenSettings = f9Opts.mavenSettings
          if (f9Opts.jrebelJar) payload.jrebelJar = f9Opts.jrebelJar
          if (action === 'start' || action === 'debug' || action === 'restart') {
            payload.jvmMemoryOptions = savedF9Prefs.jvmMemoryOptions
          }
          if (action === 'sync-modules' || action === 'clean-modules') payload.profile = opts.profile ?? (useForm ? mavenProfile : '')
          if (action === 'clean-modules') payload.expectedModules = opts.expectedModules
          if (opts.updateSnapshots === true && action !== 'hot-compile') payload.updateSnapshots = true
          if (!opts.asDependency && ['start', 'debug', 'restart'].includes(action)) {
            const plan = f9StartupPlan(targetProject, projects)
            if (plan.error) return { error: plan.error }
            if (plan.nodes.some(n => n.dependsOn.length || n.probe || n.skipJars?.length || (action === 'restart' && n.skipJars))) {
              const saved = readPrefs().projectPrefs || {}
              payload.f9Startup = plan.nodes.map(node => {
                const app = plan.apps.get(node.directory)
                const savedProfile = saved[node.directory]?.startupProfile
                const source = app.directory === targetProject.directory ? payload
                  : buildStartActionPayload('start', app, 'backend', {
                      useForm: false, asDependency: true, profile: app.profiles?.includes(savedProfile) ? savedProfile : '',
                    }).payload
                const { action, target, workspace, project, session, ...options } = source
                return { ...node, options }
              })
            }
          }
        }
        if (target === 'frontend' && (action === 'start' || action === 'restart')) {
          const discoveredFePort = targetProject.framework === 'frontend'
            ? targetProject.port
            : targetProject.frontend?.port
          const fePref = resolveProjectFrontendPref(targetProject.directory, discoveredFePort)
          if (useForm && targetProject.framework === 'frontend') {
            const rawFe = String(frontendPortInput ?? '').trim()
            const typedPort = rawFe ? Number(rawFe) : null
            const validTyped = Number.isInteger(typedPort) && typedPort >= 1 && typedPort <= 65535 ? typedPort : null
            if (rawFe && !validTyped) {
              return { error: '前端开发端口必须是 1-65535 之间的整数' }
            }
            const chosenPort = opts.port ?? (rawFe ? validTyped : fePref.discoveredPort)
            if (chosenPort != null) payload.port = Number(chosenPort)
            if (opts.port === undefined) {
              if (validTyped && (!fePref.discoveredPort || validTyped !== fePref.discoveredPort)) {
                const curPrefs = readPrefs().projectPrefs?.[targetProject.directory] || {}
                if (validTyped !== fePref.savedPort || curPrefs.customFrontendPort !== true) {
                  saveProjectPref(targetProject.directory, { frontendPort: validTyped, customFrontendPort: true })
                }
              } else if (fePref.locked && (!rawFe || validTyped === fePref.discoveredPort)) {
                saveProjectPref(targetProject.directory, { frontendPort: '', customFrontendPort: false })
              }
            }
          } else {
            const chosenPort = opts.port ?? fePref.preferredPort
            if (chosenPort != null) payload.port = Number(chosenPort)
          }
        }
        return { payload }
      }

      async function act(action, opts = {}) {
        const targetProject = opts.project || project
        const isFeApp = targetProject?.framework === 'frontend'
        const target = isFeApp ? 'frontend' : (opts.target || 'backend')
        const isBackgroundAction = action === 'hot-compile'
          || action === 'hot-deploy-jar'
          || action === 'sync-modules'
          || action === 'clean-modules'
          || (target === 'frontend' && action === 'install')
        if (!targetProject || (!isBackgroundAction && busy) || (!opts.project && pendingSelection)) return
        const targetRuntime = targetProject.directory === project?.directory ? runtime : targetProject.runtime
        const targetF9Building = Boolean(targetRuntime?.compiling || pendingF9BuildRef.current.has(targetProject.directory))
        if (target === 'backend' && targetProject.framework === 'f9' && targetF9Building
          && ['start', 'debug', 'restart', 'hot-compile', 'sync-modules', 'clean-modules'].includes(action)) return
        if (opts.openLogs) {
          if (targetProject.directory !== selected) {
            selectApp(targetProject, 'logs')
          } else {
            setViewMode('app')
            setActiveTab('logs')
            setMobileListOpen(false)
          }
        }
        const trackF9Build = target === 'backend' && targetProject.framework === 'f9'
          && (action === 'sync-modules' || action === 'clean-modules')
        if (trackF9Build) {
          const modeLabel = action === 'clean-modules' ? 'clean' : 'sync'
          pendingF9BuildRef.current.add(targetProject.directory)
          setPendingF9BuildModes(prev => ({ ...prev, [targetProject.directory]: modeLabel }))
        }
        if (!isBackgroundAction) setBusy(true)
        setActionError('')
        try {
          const built = buildStartActionPayload(action, targetProject, target, opts)
          if (built.error) throw new Error(built.error)
          const { payload } = built
          const result = await json('/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify(payload),
          })
          pollLogs.current = {}
          setData(previous => {
            if (!previous) return previous
            const updatedProjects = previous.projects.map(item => {
              if (item.directory !== targetProject.directory) return item
              const merged = result.project
                ? { ...result.project, workspaceId: item.workspaceId, workspaceTitle: item.workspaceTitle, groupName: item.groupName, groupPath: item.groupPath, subPath: item.subPath, folderSource: item.folderSource }
                : item
              return { ...merged, runtime: result.runtime }
            })
            return previous.selected === targetProject.directory
              ? { ...previous, projects: updatedProjects, runtime: result.runtime }
              : { ...previous, projects: updatedProjects }
          })
          if (target === 'frontend' && action === 'install') triggerRefresh()
          if (target === 'backend' && ['start', 'debug', 'restart'].includes(action)) {
            manualDetachedRef.current.delete(targetProject.directory)
          }
          if (['start', 'debug', 'stop', 'restart'].includes(action)) {
            setPortRefreshNonce(n => n + 1)
          }
        } catch (error) {
          setActionError(error.message)
        } finally {
          if (trackF9Build) {
            pendingF9BuildRef.current.delete(targetProject.directory)
            setPendingF9BuildModes(prev => {
              if (!Object.hasOwn(prev, targetProject.directory)) return prev
              const next = { ...prev }
              delete next[targetProject.directory]
              return next
            })
          }
          if (!isBackgroundAction) setBusy(false)
        }
      }

      async function startF10Pair(backendApp, frontendApp, { useCurrentForm = false, stayInFolder = false } = {}) {
        if (!backendApp || !frontendApp || busy) return
        const wantBackend = !backendApp.runtime?.active
        const wantFrontend = !frontendApp.runtime?.active
        if (!wantBackend && !wantFrontend) return

        let skippedFrontendReason = ''
        const tasks = []
        if (wantBackend) {
          tasks.push({
            app: backendApp,
            label: `后端 ${backendApp.name}`,
            payload: buildStartActionPayload('start', backendApp, 'backend', { useForm: useCurrentForm }).payload,
          })
        }
        if (wantFrontend) {
          const needDeps = !frontendApp.web?.depsInstalled || frontendApp.runtime?.missingDeps
          if (needDeps) {
            skippedFrontendReason = `前端「${frontendApp.name}」未安装依赖，已跳过启动，请先安装依赖`
          } else {
            tasks.push({
              app: frontendApp,
              label: `前端 ${frontendApp.name}`,
              payload: buildStartActionPayload('start', frontendApp, 'frontend', { useForm: false }).payload,
            })
          }
        }

        if (tasks.length === 0) {
          if (skippedFrontendReason) setActionError(skippedFrontendReason)
          return
        }

        const proxyWarn = wantFrontend && !skippedFrontendReason && frontendApp.web?.proxyMismatch && frontendApp.web?.matchedBackendPort
          ? `注意：前端代理指向 ${frontendApp.web.backendServerUrl}（同组后端端口为 :${frontendApp.web.matchedBackendPort}）`
          : ''

        setBusy(true)
        setActionError('')
        if (!stayInFolder) {
          const focusApp = wantBackend ? backendApp : frontendApp
          if (focusApp.directory !== selected) {
            selectApp(focusApp, 'logs')
          } else {
            setViewMode('app')
            setActiveTab('logs')
            setMobileListOpen(false)
          }
        }

        try {
          const settled = await Promise.allSettled(tasks.map(t => json('/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify(t.payload),
          })))
          const updatesByDir = new Map()
          const startedLabels = []
          const failedMsgs = []

          settled.forEach((outcome, idx) => {
            const task = tasks[idx]
            if (outcome.status === 'fulfilled') {
              updatesByDir.set(task.app.directory, outcome.value)
              const runtime = outcome.value.runtime
              if (runtime?.status === 'failed') {
                failedMsgs.push(`${task.label}（${runtime.error || '启动失败'}）`)
              } else {
                startedLabels.push(task.label)
              }
            } else {
              failedMsgs.push(`${task.label}（${outcome.reason?.message || '启动失败'}）`)
            }
          })

          if (updatesByDir.size > 0) {
            pollLogs.current = {}
            setData(previous => {
              if (!previous) return previous
              const updatedProjects = previous.projects.map(item => {
                const res = updatesByDir.get(item.directory)
                if (!res) return item
                const merged = res.project
                  ? { ...res.project, workspaceId: item.workspaceId, workspaceTitle: item.workspaceTitle, groupName: item.groupName, groupPath: item.groupPath, subPath: item.subPath, folderSource: item.folderSource }
                  : item
                return { ...merged, runtime: res.runtime }
              })
              const selRes = updatesByDir.get(previous.selected)
              return selRes
                ? { ...previous, projects: updatedProjects, runtime: selRes.runtime }
                : { ...previous, projects: updatedProjects }
            })
            setPortRefreshNonce(n => n + 1)
          }

          if (failedMsgs.length > 0) {
            const parts = []
            if (startedLabels.length > 0) parts.push(`已启动 ${startedLabels.join('、')}`)
            parts.push(`启动失败：${failedMsgs.join('；')}`)
            if (skippedFrontendReason) parts.push(skippedFrontendReason)
            setActionError(parts.join('；'))
          } else {
            const extras = [skippedFrontendReason, proxyWarn].filter(Boolean)
            if (extras.length > 0) {
              showToast({
                type: 'info',
                title: `已启动 ${startedLabels.join(' 与 ')}`,
                message: extras.join('；'),
              })
            } else {
              showToast({
                type: 'ok',
                title: tasks.length > 1 ? '前后端已并行启动' : `已启动 ${startedLabels[0]}`,
                message: `${backendApp.name} (:${backendApp.port ?? '?'}) + ${frontendApp.name} (:${frontendApp.port ?? '?'})`,
              })
            }
          }
        } finally {
          setBusy(false)
        }
      }

      async function stopFolderApps(folderObj) {
        if (!folderObj || busy) return
        setBusy(true)
        setActionError('')
        try {
          await json('/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({
              action: 'stop-folder',
              session: sessionId,
              workspace,
              folderPath: folderObj.path,
            }),
          })
          triggerRefresh()
        } catch (error) {
          setActionError(error.message)
        } finally {
          setBusy(false)
        }
      }

      async function addFolder() {
        const pathVal = addPathInput.trim()
        if (!pathVal || modalBusy) return
        setModalBusy(true)
        setModalError('')
        try {
          const res = await json('/folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({ action: 'add', path: pathVal }),
          })
          setModalMode('')
          setAddPathInput('')
          if (workspace) setWorkspace('')
          setSelectedFolder(res.folderPath)
          setViewMode(res.appCount > 1 ? 'folder' : 'app')
          triggerRefresh()
          showToast({
            type: 'ok',
            title: res.restored ? `已恢复文件夹「${res.name}」` : `已添加文件夹「${res.name}」`,
            message: `扫描到 ${res.appCount} 个应用`,
          })
        } catch (error) {
          setModalError(error.message)
        } finally {
          setModalBusy(false)
        }
      }

      async function removeFolders(paths, folderLabel = '') {
        const list = Array.isArray(paths) ? paths : [paths]
        if (!list.length) return
        setModalBusy(true)
        setModalError('')
        try {
          const res = await json('/folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({ action: 'remove', session: sessionId, workspace, paths: list }),
          })
          setCleanChecked({})
          triggerRefresh()
          if (res.removed?.length === 1) {
            const item = res.removed[0]
            showToast({
              type: 'info',
              placement: 'sidebar',
              title: `已从列表移出文件夹「${folderLabel || item.path}」`,
              message: '未删除本地文件，可随时恢复。',
              undo: async () => {
                await json('/folders', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
                  body: JSON.stringify(
                    item.source === 'custom'
                      ? { action: 'add', path: item.path }
                      : { action: 'restore', path: item.path },
                  ),
                })
                setToast(null)
                triggerRefresh()
              },
            })
          }
        } catch (error) {
          if (modalMode) setModalError(error.message)
          else showToast({ type: 'error', title: '无法移出文件夹', message: error.message })
        } finally {
          setModalBusy(false)
        }
      }

      async function restoreFolders(target) {
        setModalBusy(true)
        setModalError('')
        try {
          await json('/folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify(target === 'all' ? { action: 'restore', all: true } : { action: 'restore', path: target }),
          })
          triggerRefresh()
        } catch (error) {
          setModalError(error.message)
        } finally {
          setModalBusy(false)
        }
      }

      async function removeApps(paths, appLabel = '') {
        const list = Array.isArray(paths) ? paths : [paths]
        if (!list.length) return
        setModalBusy(true)
        setModalError('')
        try {
          const res = await json('/folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({ action: 'remove-app', session: sessionId, workspace, paths: list }),
          })
          triggerRefresh()
          if (res.removed?.length === 1) {
            const item = res.removed[0]
            showToast({
              type: 'info',
              placement: 'sidebar',
              title: `已从列表移出应用「${appLabel || item.name || item.path}」`,
              message: '未删除本地文件，可随时恢复。',
              undo: async () => {
                await json('/folders', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
                  body: JSON.stringify({ action: 'restore-app', path: item.path }),
                })
                setToast(null)
                triggerRefresh()
              },
            })
          }
        } catch (error) {
          if (modalMode) setModalError(error.message)
          else showToast({ type: 'error', title: '无法移出应用', message: error.message })
        } finally {
          setModalBusy(false)
        }
      }

      async function restoreApps(target) {
        setModalBusy(true)
        setModalError('')
        try {
          await json('/folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({ action: 'restore-app', path: target }),
          })
          triggerRefresh()
        } catch (error) {
          setModalError(error.message)
        } finally {
          setModalBusy(false)
        }
      }

      async function loadGlobalSettings(forceRefresh = false) {
        setEnvLoading(true)
        setEnvNotice(null)
        try {
          const res = await json('/settings' + (forceRefresh ? '?refresh=1' : ''))
          setEnvData(res)
          const base = JSON.parse(JSON.stringify(res.settings || {}))
          // 若历史曾把 F9 全局默认路径存在浏览器 localStorage 且服务端尚未填，自动带入草稿方便迁移
          const legacyDefaults = readPrefs().f9Defaults || {}
          if (base.f9) {
            for (const k of ['javaHome', 'mavenBin', 'mavenSettings', 'jrebelJar']) {
              if (!base.f9[k] && typeof legacyDefaults[k] === 'string' && legacyDefaults[k].trim()) {
                base.f9[k] = legacyDefaults[k].trim()
              }
            }
          }
          setEnvDraft(base)
        } catch (error) {
          setEnvNotice({ type: 'error', text: error.message })
        } finally {
          setEnvLoading(false)
        }
      }

      function focusEnvField(fullKey) {
        if (!fullKey) return
        setEnvFocusKey(fullKey)
        setTimeout(() => {
          const box = envBodyRef.current?.querySelector(`[data-env-key="${fullKey}"]`)
          if (box) {
            box.scrollIntoView({ block: 'center', behavior: 'smooth' })
            const inp = box.querySelector('input')
            if (inp) inp.focus()
          }
        }, 40)
      }

      function openSettingsModal(focusKey = '') {
        const autoFocusKey = focusKey || envSummary?.missingItems?.[0]?.key || ''
        setEnvFocusKey(autoFocusKey)
        setEnvNotice(null)
        setEnvScanResult(null)
        setModalError('')
        setModalMode('settings')
        void loadGlobalSettings(false).then(() => {
          if (autoFocusKey) focusEnvField(autoFocusKey)
        })
      }

      function updateEnvDraft(section, key, value) {
        setEnvDraft(prev => {
          const base = prev || { f10: {}, f9: {}, frontend: {}, defaults: {} }
          return {
            ...base,
            [section]: { ...(base[section] || {}), [key]: value },
          }
        })
        setEnvNotice(null)
      }

      async function saveGlobalSettings(draftOverride = null) {
        const targetDraft = draftOverride || envDraft
        if (!targetDraft || envSaving) return
        setEnvSaving(true)
        setEnvNotice(null)
        try {
          const res = await json('/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify(targetDraft),
          })
          setEnvData(res)
          setEnvDraft(JSON.parse(JSON.stringify(res.settings || {})))
          setEnvNotice({ type: 'ok', text: '全局环境配置已校验并保存生效。' })
          triggerRefresh()
        } catch (error) {
          setEnvNotice({ type: 'error', text: error.message })
        } finally {
          setEnvSaving(false)
        }
      }

      async function scanGlobalEnvironment() {
        if (envScanning || envSaving) return
        setEnvScanning(true)
        setEnvNotice(null)
        try {
          const res = await json('/settings/scan', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({}),
          })
          setEnvScanResult(res)
          const total = (res.f10Gradle?.length || 0)
            + (res.f10Java21?.length || 0)
            + (res.f9Java8?.length || 0)
            + (res.f9Maven?.length || 0)
            + (res.f9Jrebel?.length || 0)
          if (!total) {
            setEnvNotice({
              type: 'error',
              text: '在本地盘符根 1-2 层未发现 Gradle / JDK 工具目录，请直接在下方填写实际路径。',
            })
          }
        } catch (error) {
          setEnvNotice({ type: 'error', text: error.message })
        } finally {
          setEnvScanning(false)
        }
      }

      function applyRecommendedScan(autoSave = false) {
        if (!envScanResult || !envDraft) return
        const resMap = envData?.resolved || {}
        const next = JSON.parse(JSON.stringify(envDraft))
        next.f10 = next.f10 || {}
        next.f9 = next.f9 || {}
        const needsFill = (entry, current) => {
          const path = String(current || '').trim()
          return !path || (entry?.status === 'invalid' && path === entry.manual)
        }

        const topGradle = envScanResult.f10Gradle?.[0] || null
        if (needsFill(resMap.f10?.gradleLauncher, next.f10.gradleLauncher) && resMap.f10?.gradleLauncher?.status !== 'auto' && topGradle) {
          next.f10.gradleLauncher = topGradle.path
        }
        const canDeduceJava21 = Boolean(
          topGradle && next.f10.gradleLauncher === topGradle.path && topGradle.deducedJavaHome,
        )
        if (needsFill(resMap.f10?.javaHome, next.f10.javaHome) && resMap.f10?.javaHome?.status !== 'auto') {
          if (canDeduceJava21) next.f10.javaHome = ''
          else if (envScanResult.f10Java21?.[0]) next.f10.javaHome = envScanResult.f10Java21[0].path
        }
        if (needsFill(resMap.f9?.javaHome, next.f9.javaHome) && resMap.f9?.javaHome?.status !== 'auto' && envScanResult.f9Java8?.[0]) {
          next.f9.javaHome = envScanResult.f9Java8[0].path
        }
        if (needsFill(resMap.f9?.mavenBin, next.f9.mavenBin) && resMap.f9?.mavenBin?.status !== 'auto' && envScanResult.f9Maven?.[0]) {
          next.f9.mavenBin = envScanResult.f9Maven[0].path
        }

        setEnvDraft(next)
        if (autoSave) {
          void saveGlobalSettings(next)
        } else {
          setEnvNotice({ type: 'ok', text: '已将推荐路径填入上方草稿，点击「保存并生效」即可完成校验。' })
        }
      }

      function startupCard() {
        const root = { ...project, port: configDraft.application.port || project.port, runtime }
        const target = root.directory
        const edits = startupEdits || {}
        const plan = f9StartupPlan(root, projects, edits)
        const { apps, error, config } = plan
        const selected = apps.get(flow.selected) || root
        const current = config(selected.directory)
        const { dependsOn = [], probe = {} } = current
        const layout = startupEdits && startupDraft.layout || plan.layout
        const compact = flowWidth < 600
        const points = compact ? layout.compact || {} : layout
        const suggested = f9StartupPlan(root, projects, edits, true)
        const canSuggest = !suggested.error && Object.keys(suggested.additions).length > 0
        const candidates = [...apps.values()].filter(p => p.directory !== selected.directory && p.directory !== target)
        const hints = new Map((selected.startupHints || []).map(hint => [hint.directory, hint]))
        candidates.sort((a, b) => Number(hints.has(b.directory)) - Number(hints.has(a.directory)))
        const query = candidates.length > 6 ? startupFilter.trim().toLowerCase() : ''
        const filtered = candidates.filter(p => !query || [p.name, p.port, p.directory].join(' ').toLowerCase().includes(query))
        const preview = !plan.current.dependsOn?.length && !Object.values(edits).some(item => item.dependsOn) && canSuggest ? suggested : plan
        const warnings = new Set(preview.warnings)
        const linked = new Set(plan.nodes.map(n => n.directory))
        const changed = Object.keys(edits).filter(dir => dir !== target && apps.has(dir))
        for (const app of preview.stages.flat()) {
          const port = Number(app.port)
          if (!port || app.runtime?.active) continue
          const owner = projects.find(p => p.directory !== app.directory && p.runtime?.active && Number(p.runtime.port || p.port) === port)
          const process = conflictByPort.get(port)
          if (owner || process) warnings.add(app.name + ' 的端口 ' + port + ' 已被 ' +
            (owner ? owner.name + '（' + owner.directory + '）' : process.conflictProcess + '（PID ' + process.conflictPid + '）') + ' 占用。')
        }
        const appName = app => app.name || app.displayName
        const setEdits = (next, positions = layout) => {
          setFlow({ selected: selected.directory })
          setStartupDraft({ directory: target, edits: next, layout: positions })
          setConfigNotice(null)
        }
        const patch = fields => setEdits({ ...edits, [selected.directory]: { ...current, ...fields } })
        const setProbe = (key, value) => patch({ probe: { ...probe, [key]: value } })
        const disconnect = (from, to) => {
          const old = config(to)
          setEdits({ ...edits, [to]: { ...old, dependsOn: old.dependsOn.filter(dir => dir !== from) } })
          setFlow({ selected: to })
        }
        const connect = (from, to) => {
          const fail = message => setFlow({ selected: selected.directory, error: message })
          if (from === to) return fail('不能连接应用自身。')
          const seen = new Set()
          function loops(dir) {
            if (dir === to) return true
            if (seen.has(dir)) return false
            seen.add(dir)
            return (config(dir).dependsOn || []).some(loops)
          }
          if (loops(from)) return fail('这条连线会造成循环依赖，请先断开原来的连线。')
          if (from === target) return fail(root.name + ' 是启动目标，请把其他应用连向它。')
          const old = config(to)
          const deps = old.dependsOn || []
          if (deps.includes(from)) return fail('这两个应用已经连接。')
          setEdits({ ...edits, [to]: { ...old, dependsOn: [...deps, from] } })
        }
        return h('section', { key: 'startup', className: 'f10-cfg-card f10-deps', 'aria-label': '启动依赖' },
          h('div', { className: 'f10-cfg-card-head' },
            h('span', { className: 'f10-cfg-title' }, icon('workflow'), '启动顺序',
              h('small', null, preview === suggested ? '待确认' : plan.nodes.length > 1 ? (plan.nodes.length - 1) + ' 个前置应用' : '独立启动')),
            h('div', { className: 'f10-deps-tools' },
              apps.size > 1 ? h('button', {
                type: 'button', className: 'f10-btn f10-btn--sm', onClick: () => setEdits(edits, {}),
              }, icon('layout'), '自动整理') : null,
              dependsOn.length ? h('button', {
                type: 'button', className: 'f10-btn f10-btn--sm', title: '断开 ' + selected.name + ' 的所有前置应用',
                onClick: () => patch({ dependsOn: [] }),
              }, '清空选择') : null,
              canSuggest ? h('button', {
                type: 'button', className: 'f10-btn f10-btn--sm f10-btn--primary',
                title: '补全建议依赖，保存后生效：' + suggested.stages.map(group => group.map(appName).join(' + ')).join(' → '),
                onClick: () => { setEdits({ ...edits, ...suggested.additions }); setStartupFilter('') },
              }, icon('bolt'), '采用建议') : null)),
          apps.size > 1 ? startupCanvas(root, plan, preview, edits, points, flow, setFlow,
            (dir, point) => setEdits(edits, compact ? { ...layout, compact: { ...points, [dir]: point } } : { ...layout, [dir]: point }),
            connect, disconnect, flowWidth, flowScroll) : null,
          apps.size > 1 ? h('div', { className: 'f10-flow-foot' },
            h('small', null, flow.pin ? '点击另一张卡片完成连线，按 Esc 取消' :
              '拖动卡片排版，拖动圆点连线。' + (preview === suggested ? '点击虚线采用该连接。' : '点击连线断开。')),
            h('small', null, preview.stages.some(stage => stage.length > 1) ? '同一步并行启动，已就绪的应用直接复用' : '已就绪的应用直接复用')) :
            h('small', null, '当前工作区没有其他 F9 应用，可在本机添加工程后配置。'),
          error || flow.error ? h('div', { role: 'alert', className: 'f10-notice f10-notice--error' }, error || flow.error) : null,
          ...[...warnings].map(warning => h('div', { key: warning, className: 'f10-flow-tip' }, icon('warning'), h('span', { style: { color: 'var(--f10-warn)' } }, warning))),
          changed.map(dir => h('small', { key: dir }, linked.has(dir) ? '保存时也会更新 ' + apps.get(dir).name + ' 的启动设置。' :
            apps.get(dir).name + ' 尚未连到 ' + root.name + '，本次不会保存它的启动设置。')),
          h('div', { className: 'f10-flow-tools' },
          h('strong', null, selected.name),
          candidates.length ? h('details', { key: 'choose' },
          h('summary', null, '勾选前置应用（' + dependsOn.length + '）'),
          candidates.length > 6 ? h('input', {
            type: 'search', 'aria-label': '筛选前置应用', placeholder: '搜索应用名、路径或端口', value: startupFilter,
            onChange: event => setStartupFilter(event.target.value),
          }) : null,
          candidates.length ? h('div', { className: 'f10-deps-list' },
            !filtered.length ? h('small', null, '没有匹配的应用') : null,
            filtered.map(app => {
              const dir = app.directory
              const checked = dependsOn.includes(dir)
              const hint = hints.get(dir)
              return h('label', { key: dir, className: 'f10-deps-item', 'data-checked': checked, title: dir },
                h('input', {
                  type: 'checkbox', checked, 'aria-label': '先启动 ' + appName(app),
                  onChange: event => event.target.checked ? connect(dir, selected.directory) : disconnect(dir, selected.directory),
                }),
                h('span', { className: 'f10-deps-app' },
                  h('strong', null, appName(app)),
                  h('small', null, dir),
                  hint ? h('small', { title: hint.reason }, '建议 · ' + hint.reason) : null),
                h('span', { className: 'f10-deps-port' }, ':' + (app.port || '?')))
            })) : null) : null,
          h('details', { key: 'checks' },
            h('summary', null, '就绪检查与 JAR 扫描'),
            h('div', { className: 'f10-form-grid' },
              h('small', { className: 'f10-field--full' }, '点选卡片切换应用。默认检查应用首页是否返回 2xx。需要确认业务可用时，填写只读接口和成功文本。POST 发送空对象，请勿填写凭据。'),
              field('检查路径', h('input', {
                'aria-label': '检查路径', type: 'text', maxLength: 512, placeholder: '/rest/health', value: probe.path || '',
                onChange: e => setProbe('path', e.target.value),
              })),
              field('请求方式', h('select', {
                'aria-label': '请求方式', value: probe.method || 'GET', onChange: e => setProbe('method', e.target.value),
              }, h('option', { value: 'GET' }, 'GET'), h('option', { value: 'POST' }, 'POST'))),
              field('成功响应包含', h('input', {
                'aria-label': '成功响应包含', type: 'text', maxLength: 256, placeholder: '例如 "ready":true', value: probe.expect || '',
                onChange: e => setProbe('expect', e.target.value),
              })),
              field('本机代理端口', h('input', {
                'aria-label': '本机代理端口', type: 'number', min: 1, max: 65535, placeholder: '可选，用于同时检查代理', value: probe.proxyPort || '',
                onChange: e => setProbe('proxyPort', e.target.value),
              })),
              field('跳过注解扫描的 JAR', h('input', {
                'aria-label': '跳过注解扫描的 JAR', type: 'text', placeholder: '完整文件名，多个用逗号分隔',
                value: current.jarText ?? (current.skipJars || []).join(', '), onChange: e => patch({ jarText: e.target.value }),
              }), true),
              h('small', { className: 'f10-field--full' }, '仅排除已确认无需 Tomcat 扫描的依赖。误填可能导致接口或组件未加载。')))))
      }

      function saveStartupPlan(plan) {
        const projectPrefs = { ...readPrefs().projectPrefs }
        for (const { directory, ...settings } of plan.nodes) {
          if (!startupEdits[directory]) continue
          projectPrefs[directory] = { ...projectPrefs[directory], f9Startup: settings }
        }
        if (startupDraft.layout) {
          projectPrefs[project.directory] = { ...projectPrefs[project.directory], f9StartupLayout: startupDraft.layout }
        }
        if (!writePrefs({ projectPrefs })) throw new Error('无法保存启动依赖，请检查本地存储是否可用。')
        setStartupDraft(null)
        setFlow({})
      }

      async function saveConfig() {
        if (!project || !configDraft || configProject !== project.directory || configSaving) return
        setConfigSaving(true)
        setConfigNotice(null)
        try {
          const plan = startupEdits && f9StartupPlan({ ...project, port: configDraft.application.port || project.port }, projects, startupEdits)
          if (plan?.error) throw new Error(plan.error)
          if (plan && !configDirty && writeF9MemoryForm(jvmMemoryForm) === jvmMemoryForm.saved) {
            saveStartupPlan(plan)
            setConfigNotice({ type: 'ok', text: '启动设置已保存到本机，下次启动时生效。', local: true })
            return
          }
          const rawDebug = String(debugPortInput || '').trim()
          const parsedDebug = Number(rawDebug)
          const rawFe = String(frontendPortInput ?? '').trim()
          const parsedFe = Number(rawFe)
          const prefPatch = { customVisitPath: customVisitInput.trim() }
          if (project.framework !== 'frontend') {
            if (!rawDebug || (Number.isInteger(parsedDebug) && parsedDebug === globalDefaultDebugPort)) {
              prefPatch.debugPort = ''
              prefPatch.customDebugPort = false
              if (rawDebug) setDebugPortInput('')
            } else if (Number.isInteger(parsedDebug) && parsedDebug >= 1 && parsedDebug <= 65535) {
              prefPatch.debugPort = parsedDebug
              prefPatch.customDebugPort = true
            } else {
              throw new Error('后端调试端口必须是 1-65535 之间的整数，或留空以自动顺延')
            }
          } else {
            const fePref = resolveProjectFrontendPref(project.directory, project.port)
            if (!rawFe || (Number.isInteger(parsedFe) && parsedFe === fePref.discoveredPort)) {
              if (fePref.locked || !rawFe) {
                prefPatch.frontendPort = ''
                prefPatch.customFrontendPort = false
              }
              if (fePref.discoveredPort) setFrontendPortInput(String(fePref.discoveredPort))
            } else if (Number.isInteger(parsedFe) && parsedFe >= 1 && parsedFe <= 65535) {
              prefPatch.frontendPort = parsedFe
              prefPatch.customFrontendPort = true
            } else {
              throw new Error('前端开发端口必须是 1-65535 之间的整数，或留空以跟随工程配置')
            }
          }
          const isF9 = project.framework === 'f9'
          const jvmMemoryOptions = writeF9MemoryForm(jvmMemoryForm)
          const memoryChanged = isF9 && jvmMemoryOptions !== jvmMemoryForm.saved
          const sibFe = project.framework !== 'frontend' ? findSiblingFrontendWithVar(project) : null
          const res = await json('/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({
              session: sessionId,
              workspace,
              project: project.directory,
              ...configDraft,
              ...(isF9 ? { jvmMemoryOptions, javaHome: javaHomeInput.trim() } : {}),
              syncFrontendProxy: project.framework !== 'frontend' ? syncFrontendProxy : false,
              ...(sibFe ? { frontendDirectory: sibFe.directory } : {}),
            }),
          })
          saveProjectPref(project.directory, prefPatch)
          if (plan) saveStartupPlan(plan)
          if (isF9) {
            saveF9Prefs(project.directory, {
              syncModules: syncModulesInput, javaHome: javaHomeInput.trim(),
              moduleSyncMode: moduleSyncModeInput,
              mavenBin: mavenBinInput.trim(), mavenSettings: mavenSettingsInput.trim(),
              jrebelJar: jrebelJarInput.trim(), jvmMemoryOptions,
            }, false)
            setJvmMemoryForm(current => current.directory === project.directory
              ? { ...current, saved: jvmMemoryOptions } : current)
          }
          setConfigData(res.config)
          setConfigDraft(JSON.parse(JSON.stringify(res.config)))
          setConfigDirty(false)
          setRawProject('')
          setConfigNotice({
            type: 'ok',
            text: memoryChanged ? (appActive ? '内存配置已保存，重启当前应用后生效。' : '内存配置已保存，下次启动时生效。')
              : appActive
              ? '配置已保存（端口/路径等工程配置修改需重启服务生效；自定义访问入口已立即生效）。'
              : '配置已保存。',
          })
          triggerRefresh()
        } catch (error) {
          setConfigNotice({ type: 'error', text: error.message })
        } finally {
          setConfigSaving(false)
        }
      }

      function changeJvmMemoryMode(mode) {
        const parsed = readF9MemoryForm(writeF9MemoryForm(jvmMemoryForm))
        if (mode === 'custom' && parsed.mode === 'advanced') {
          setConfigNotice({ type: 'error', text: '高级参数无法换算为整数 MB，请修改参数后再切换。' })
          return
        }
        setConfigNotice(null)
        setJvmMemoryForm({ ...parsed, mode, saved: jvmMemoryForm.saved, directory: jvmMemoryForm.directory })
      }

      function fillJvmMemoryAdvice(fields, options) {
        setJvmMemoryForm(current => {
          const args = (writeF9MemoryForm(current).match(/\S+/g) || [])
            .filter(argument => !fields.some(field => argument.startsWith(field.flag)))
          args.push(...fields.map(field => field.flag + options[field.key] + 'm'))
          return { ...readF9MemoryForm(args.join(' ')), saved: current.saved, directory: current.directory }
        })
        focusJvmMemoryRef.current = project.directory
        setActiveTab('config')
      }

      async function saveRawConfig() {
        if (!project || rawSaving) return
        setRawSaving(true)
        setRawNotice(null)
        try {
          const res = await json('/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({
              mode: 'raw',
              session: sessionId,
              workspace,
              project: project.directory,
              file: rawFileId,
              content: rawContent,
            }),
          })
          setRawContent(res.content)
          setRawSavedContent(res.content)
          setConfigProject('')
          setRawNotice({
            type: 'ok',
            text: appActive ? `${rawFileId} 已保存，重启后生效。` : `${rawFileId} 已保存。`,
          })
          triggerRefresh()
        } catch (error) {
          setRawNotice({ type: 'error', text: error.message })
        } finally {
          setRawSaving(false)
        }
      }

      async function testDb() {
        if (!project || dbCheckState?.checking) return
        setDbCheckState({ checking: true })
        try {
          const res = await json('/check-db', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-F10-Action': '1' },
            body: JSON.stringify({
              session: sessionId,
              workspace,
              project: project.directory,
              url: configDraft?.jdbc?.url || '',
            }),
          })
          setDbCheckState({ checking: false, ...res })
        } catch (error) {
          setDbCheckState({ checking: false, ok: false, message: error.message })
        }
      }

      function updateDraft(section, key, value) {
        setConfigDraft(prev => {
          if (!prev) return prev
          return { ...prev, [section]: { ...prev[section], [key]: value } }
        })
        setConfigDirty(true)
        setConfigNotice(null)
        if (section === 'application' && key === 'port') {
          setSyncFrontendProxy(Boolean(findSiblingFrontendWithVar(project) || project?.frontend))
        }
      }

      const rawDirty = rawLoadedFile === rawFileId && rawProject === project?.directory && rawContent !== rawSavedContent
      const showSidebar = !sessionId || assembledFolders.length > 1 || projects.length > 1

      const workspaceSelect = sessionId ? null : h('select', {
        'aria-label': '筛选工作区',
        value: workspace,
        disabled: busy,
        onChange: event => {
          setWorkspace(event.target.value)
          setSelectedFolder('')
          setSelected('')
          setProfile('')
          setConnectionError('')
          setActionError('')
        },
      },
      h('option', { value: '' }, '全部工作区'),
      (loadedView?.workspaces || []).map(item => h('option', { key: item.id, value: item.id, title: item.path }, item.title)))

      function renderAppRow(item, { folder = null } = {}) {
        const itemRuntime = item.runtime || { status: 'idle', active: false }
        const isSelected = effectiveViewMode === 'app' && project?.directory === item.directory
        const itemActive = Boolean(itemRuntime.active)
        const itemRunning = itemRuntime.status === 'running'
        const itemIsFe = item.framework === 'frontend'
        const itemFePref = itemIsFe ? resolveProjectFrontendPref(item.directory, item.port) : null
        const effectiveItemPort = itemIsFe
          ? (itemRuntime.active && itemRuntime.port ? itemRuntime.port : (itemFePref.preferredPort ?? item.port))
          : item.port
        const customPath = readPrefs().projectPrefs?.[item.directory]?.customVisitPath || ''
        const visitUrl = resolveEffectiveUrl(item, itemRuntime, customPath)
        const displayTitle = item.name
        const subHint = (item.subPath && item.subPath !== item.name) ? item.subPath : ''

        const elapsedMs = getRunElapsedMs(itemRuntime, nowMs)
        const elapsedStr = formatDurationLabel(elapsedMs)
        const portConflict = (!itemActive && effectiveItemPort) ? conflictByPort.get(effectiveItemPort) : null
        let subStateText = ''
        let subStateTone = ''
        const debugTag = (itemActive && !itemIsFe && itemRuntime.debug && itemRuntime.debugPort)
          ? `调试:${itemRuntime.debugPort}`
          : ''
        if (itemRuntime.installing) {
          subStateText = '安装依赖中…'
          subStateTone = 'accent'
        } else if (itemRuntime.status === 'failed') {
          subStateText = '失败' + (elapsedStr ? ` · ${elapsedStr}` : '')
          subStateTone = 'bad'
        } else if (itemRuntime.status === 'starting' || itemRuntime.status === 'waiting-debugger' || itemRuntime.status === 'stopping') {
          const base = states[itemRuntime.status] || itemRuntime.status
          const parts = [base]
          if (elapsedStr && itemRuntime.status !== 'stopping') parts.push(elapsedStr)
          if (debugTag && itemRuntime.status !== 'stopping') parts.push(debugTag)
          subStateText = parts.join(' · ')
          subStateTone = 'warn'
        } else if (itemRuntime.status === 'running') {
          const parts = []
          if (elapsedStr) parts.push(`启动耗时 ${elapsedStr}`)
          if (debugTag) parts.push(debugTag)
          subStateText = parts.join(' · ')
          subStateTone = 'accent'
        } else if (portConflict) {
          subStateText = `⚠ :${effectiveItemPort} 被 ${portConflict.conflictProcess} 占用`
          subStateTone = 'warn'
        } else if (itemFePref?.mismatch) {
          subStateText = `偏好 :${itemFePref.savedPort} ≠ 工程 :${itemFePref.discoveredPort}`
          subStateTone = 'warn'
        } else if (itemIsFe && item.portDiagnostic && !itemFePref?.locked) {
          subStateText = '⚠ 端口配置无效'
          subStateTone = 'warn'
        } else if (itemRuntime.status === 'stopped') {
          subStateText = '已停止'
        } else if (itemIsFe && !item.web?.depsInstalled && itemRuntime.status === 'idle') {
          subStateText = '未安装依赖'
        }

        const row = h('div', {
          key: item.directory,
          role: 'button',
          tabIndex: 0,
          className: 'f10-item',
          'data-selected': isSelected ? 'true' : 'false',
          onClick: () => selectApp(item),
          onKeyDown: event => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              selectApp(item)
            }
          },
        },
        h('div', { className: 'f10-item-top' },
          h('div', { className: 'f10-item-title' },
            h('span', { className: 'f10-dot', 'data-state': itemRuntime.status }),
            h('span', { className: 'f10-item-name', title: item.directory }, displayTitle),
            h('span', { className: 'f10-badge ' + frameworkBadgeClass(item.framework) }, frameworkLabels[item.framework] || 'F10')),
          h('div', { className: 'f10-item-right' },
            h('span', { className: 'f10-item-port' }, effectiveItemPort ? `:${effectiveItemPort}` : ':?'),
            itemRunning && visitUrl ? h('a', {
              className: 'f10-mini-btn f10-mini-btn--visit',
              href: visitUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
              title: '打开访问：' + visitUrl,
              onClick: event => event.stopPropagation(),
            }, '↗') : null,
            h('button', {
              type: 'button',
              className: 'f10-mini-btn ' + (itemActive ? 'f10-mini-btn--stop' : 'f10-mini-btn--start'),
              disabled: busy || itemRuntime.status === 'stopping' || Boolean(itemRuntime.installing),
              onClick: event => {
                event.stopPropagation()
                void act(itemActive ? 'stop' : 'start', { project: item, openLogs: !itemActive })
              },
            }, itemActive ? '停止' : '启动'),
            !sessionId ? h('button', {
              type: 'button',
              className: 'f10-mini-btn f10-mini-btn--ghost f10-hover-x',
              disabled: busy || itemActive,
              'aria-label': `从列表移出应用 ${item.name}`,
              title: itemActive ? '运行中不可移出，请先停止服务' : '仅从列表移出此应用（不删除本地文件）',
              onClick: event => {
                event.stopPropagation()
                void removeApps(item.directory, item.name)
              },
            }, icon('trash')) : null)),
        (subStateText || subHint) ? h('div', { className: 'f10-item-sub' },
          subStateText ? h('span', {
            className: 'f10-item-state' + (subStateTone ? ` f10-item-state--${subStateTone}` : ''),
            title: itemRuntime.error || undefined,
          }, subStateText) : null,
          subHint ? h('span', { className: 'f10-item-subpath', title: subHint }, subHint) : null) : null)

        const modules = appModules(item)
        if (!modules.length) return row
        const needle = listSearch.trim().toLowerCase()
        const matches = needle && modules.some(child => child.name.toLowerCase().includes(needle))
        const key = 'modules:' + normKey(item.directory)
        const searchKey = 'search:' + key
        const expanded = matches ? expandedMap[searchKey] !== needle : Boolean(expandedMap[key])
        return h('div', { key: item.directory, className: 'f10-app-branch' },
          h('button', {
            type: 'button', className: 'f10-folder-caret',
            'data-open': expanded ? 'true' : 'false', 'aria-expanded': expanded,
            'aria-label': `${expanded ? '收起' : '展开'} ${item.name} 的子工程`,
            title: `${modules.length} 个子工程`,
            onClick: () => setExpandedMap(prev => matches
              ? { ...prev, [searchKey]: expanded ? needle : '' }
              : { ...prev, [key]: !expanded }),
          }, icon('chevron')),
          row,
          expanded ? h('ul', { className: 'f10-modules', 'aria-label': item.name + ' 的子工程' },
            modules.map(child => h('li', { key: child.directory, title: child.directory },
              icon('folder'), child.name))) : null)
      }

      const allFoldersExpanded = visibleFolderEntries.length > 0 && visibleFolderEntries.every(({ folder }) => {
        const manual = expandedMap[normKey(folder.path)]
        return manual !== undefined ? manual : true
      })

      function toggleAllFolders() {
        const nextOpen = !allFoldersExpanded
        const nextMap = { ...expandedMap }
        for (const { folder } of visibleFolderEntries) {
          nextMap[normKey(folder.path)] = nextOpen
        }
        setExpandedMap(nextMap)
      }

      const inDebugMode = Boolean(effectiveViewMode === 'app' && project && project.framework !== 'frontend' && activeTab === 'debug')
      const hasSidebar = inDebugMode || showSidebar
      const visibleSidebar = hasSidebar && !sidebarCollapsed

      const dbgStateView = debugState || {
        connected: false,
        attaching: false,
        paused: false,
        debugPort: runtime?.debugPort || null,
        thread: '',
        location: null,
        frames: [],
        locals: [],
        localsWarning: '',
        breakpoints: [],
        consoleLines: [],
        lastThreadDump: null,
        error: '',
      }
      const dbgBps = dbgStateView.breakpoints || []
      const bpCountByModule = new Map()
      const bpCountByFile = new Map()
      for (const bp of dbgBps) {
        if (bp.moduleName) bpCountByModule.set(bp.moduleName, (bpCountByModule.get(bp.moduleName) || 0) + 1)
        if (bp.moduleName && bp.relativePath) {
          const fKey = `${bp.moduleName}::${bp.relativePath}`
          bpCountByFile.set(fKey, (bpCountByFile.get(fKey) || 0) + 1)
        }
      }

      const renderDbgTreeLeaf = (file, showSub = false) => {
        const isCur = openSource && !openSource.notFound && openSource.id === file.id
        const fileBpCnt = bpCountByFile.get(file.id) || 0
        return h('button', {
          key: file.id,
          type: 'button',
          className: 'f10-dbg-tree-row',
          'data-selected': isCur ? 'true' : 'false',
          title: `${file.moduleName} / ${file.relativePath}`,
          onClick: () => {
            void openSourceFile(project, file.moduleName, file.relativePath)
            setMobileListOpen(false)
          },
        },
        h('span', { className: 'f10-dbg-tree-c', 'aria-hidden': true }, 'C'),
        h('span', { className: 'f10-dbg-tree-label' }, `${file.className}.java`),
        showSub ? h('span', { className: 'f10-dbg-tree-sub', title: `${file.moduleName} · ${file.packageName}` }, file.packageName || file.moduleName) : null,
        fileBpCnt > 0 ? h('span', { className: 'f10-dbg-tree-bp', title: `${fileBpCnt} 个断点` }) : null,
        fileBpCnt > 1 ? h('span', { className: 'f10-dbg-tree-cnt' }, String(fileBpCnt)) : null)
      }

      const debugSidebar = inDebugMode ? h('aside', {
        className: 'f10-sidebar',
        'data-open': mobileListOpen ? 'true' : 'false',
        'aria-label': '工程源码二级菜单',
      },
      h('div', { className: 'f10-side-subhead' },
        h('div', { className: 'f10-side-subback' },
          h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            title: '返回一级工程列表与运行日志',
            onClick: () => {
              setActiveTab('logs')
              setMobileListOpen(false)
            },
          }, icon('back'), '返回工程列表'),
          h('button', {
            type: 'button',
            className: 'f10-mini-btn f10-mini-btn--ghost',
            disabled: sourceListLoading,
            title: '重新扫描模块与源码',
            onClick: () => {
              if (sourceQuery.trim()) void loadSourceList(project, sourceQuery)
              else void loadSourceTree(project)
            },
          }, icon('refresh'))),
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } },
          h('span', {
            style: { fontSize: '12.5px', fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            title: project.directory,
          }, project.name || '工程源码'),
          h('span', { className: 'f10-badge' }, `${sourceTree.rootCount || sourceFiles.rootCount || 0} 模块`)),
        h('div', { className: 'f10-search' },
          icon('search'),
          h('input', {
            type: 'search',
            'aria-label': '搜类名、包名或模块',
            placeholder: '搜类名 / 包名 / 模块…',
            value: sourceQuery,
            onChange: event => setSourceQuery(event.target.value),
          }))),
      h('div', { className: 'f10-dbg-tree' },
        sourceListLoading
          ? h('div', { style: { padding: '8px', fontSize: '12px', color: 'var(--f10-faint)' } }, '正在扫描源码…')
          : (sourceQuery.trim()
            ? (sourceFiles.files.length
              ? sourceFiles.files.map(file => renderDbgTreeLeaf(file, true))
              : h('div', { style: { padding: '8px', fontSize: '12px', color: 'var(--f10-faint)' } }, '未找到匹配的 Java 源码文件。'))
            : (sourceTree.modules.length
              ? sourceTree.modules.map(mod => {
                const modOpen = Boolean(sourceTreeExp.modules[mod.moduleName])
                const modData = sourceTree.packagesByModule[mod.moduleName]
                const modBpCnt = bpCountByModule.get(mod.moduleName) || 0
                return h('div', { key: mod.moduleName },
                  h('button', {
                    type: 'button',
                    className: 'f10-dbg-tree-row',
                    'data-empty': !mod.hasFiles ? 'true' : 'false',
                    title: mod.hasFiles ? `模块：${mod.moduleName}` : `${mod.moduleName}（无 .java 源码）`,
                    onClick: () => {
                      if (!mod.hasFiles) return
                      const nextOpen = !modOpen
                      setSourceTreeExp(prev => ({
                        ...prev,
                        modules: { ...prev.modules, [mod.moduleName]: nextOpen },
                      }))
                      if (nextOpen && !modData) void loadModulePackages(project, mod.moduleName)
                    },
                  },
                  h('span', { className: 'f10-dbg-tree-caret', 'data-open': modOpen ? 'true' : 'false' }, icon('chevron')),
                  icon('folder'),
                  h('span', { className: 'f10-dbg-tree-label', style: { fontWeight: 700 } }, mod.moduleName),
                  !mod.hasFiles ? h('span', { className: 'f10-dbg-tree-cnt' }, '空') : null,
                  modData ? h('span', { className: 'f10-dbg-tree-cnt' }, String(modData.fileCount)) : null,
                  modBpCnt > 0 ? h('span', { className: 'f10-dbg-tree-bp', title: `含 ${modBpCnt} 个断点` }) : null),
                  modOpen ? h('div', { className: 'f10-dbg-tree-group' },
                    sourceTreeLoadingMod === mod.moduleName && !modData
                      ? h('div', { style: { padding: '4px 6px', fontSize: '11.5px', color: 'var(--f10-faint)' } }, '加载包结构…')
                      : (modData?.packages?.length
                        ? modData.packages.map(pkg => {
                          const pKey = `${mod.moduleName}::${pkg.packageName}`
                          const pkgOpen = Boolean(sourceTreeExp.pkgs[pKey])
                          return h('div', { key: pKey },
                            h('button', {
                              type: 'button',
                              className: 'f10-dbg-tree-row',
                              title: pkg.packageName,
                              onClick: () => setSourceTreeExp(prev => ({
                                ...prev,
                                pkgs: { ...prev.pkgs, [pKey]: !pkgOpen },
                              })),
                            },
                            h('span', { className: 'f10-dbg-tree-caret', 'data-open': pkgOpen ? 'true' : 'false' }, icon('chevron')),
                            icon('pkg'),
                            h('span', { className: 'f10-dbg-tree-label' }, pkg.packageName),
                            h('span', { className: 'f10-dbg-tree-cnt' }, String(pkg.files.length))),
                            pkgOpen ? h('div', { className: 'f10-dbg-tree-group' },
                              pkg.files.map(file => renderDbgTreeLeaf(file, false))) : null)
                        })
                        : h('div', { style: { padding: '4px 6px', fontSize: '11.5px', color: 'var(--f10-faint)' } }, '该模块暂无 Java 文件'))) : null)
              })
              : h('div', { style: { padding: '8px', fontSize: '12px', color: 'var(--f10-faint)' } }, '未扫描到 Java 源码根目录。'))),
        (sourceQuery.trim() && sourceFiles.truncated) || sourceTree.legacyFallback
          ? h('div', { style: { padding: '6px 8px', fontSize: '11px', color: 'var(--f10-warn)' } },
            sourceTree.legacyFallback
              ? '当前按兼容模式聚合前 400 个类；重启 DSH 后支持按模块懒加载全工程源码。'
              : '匹配结果较多仅显示前 400 项，请输入更精确的关键字。') : null)) : null

      const appSidebar = showSidebar ? h('aside', { className: 'f10-sidebar', 'data-open': mobileListOpen ? 'true' : 'false', 'aria-label': 'Epoint 文件夹与项目列表' },
        h('div', { className: 'f10-side-head' },
          h('div', { className: 'f10-side-title-row' },
            h('div', { className: 'f10-brand' },
              h('span', { className: 'f10-mark', 'aria-hidden': true }, 'EP'),
              h('span', { className: 'f10-side-title' }, 'Epoint 运行')),
            restoredView ? h('span', { className: 'f10-badge', role: 'status' }, connectionError ? '状态待更新' : '正在刷新状态…')
              : h('span', { className: 'f10-badge ' + (activeAppCount ? 'f10-badge--ok' : '') },
                activeAppCount ? `${activeAppCount} 运行中` : `${assembledFolders.length} 组`)),
          h('div', { className: 'f10-side-tools' },
            !sessionId ? h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              title: '添加本地项目文件夹',
              onClick: () => { setModalError(''); setModalMode('add') },
            }, '+ 添加') : null,
            !sessionId ? h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              title: '清理与管理列表文件夹',
              onClick: () => { setModalError(''); setCleanChecked({}); setModalMode('clean') },
            }, '清理', hiddenTotal > 0 ? h('span', { className: 'f10-badge f10-badge--warn' }, String(hiddenTotal)) : null) : null,
            h('div', { className: 'f10-side-tools-right' },
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                title: '配置本机 JDK / Gradle / Maven / 前端运行环境（默认自动探测，探测不到可手动维护）',
                onClick: () => openSettingsModal(''),
              }, icon('settings'), '环境',
              (envSummary?.relevantMissingCount > 0)
                ? h('span', { className: 'f10-badge f10-badge--warn' }, String(envSummary.relevantMissingCount))
                : null),
              visibleFolderEntries.length > 0 ? h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                disabled: Boolean(listSearch.trim()),
                title: listSearch.trim() ? '搜索状态下默认全部展开' : (allFoldersExpanded ? '全部收起文件夹' : '全部展开文件夹'),
                onClick: toggleAllFolders,
              }, icon(allFoldersExpanded ? 'fold' : 'unfold')) : null,
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                title: '重新扫描工作区',
                onClick: triggerRefresh,
              }, icon('refresh')))),
          workspaceSelect,
          h('div', { className: 'f10-pills' },
            h('button', {
              type: 'button',
              className: 'f10-pill',
              'aria-pressed': listFilter === 'all' ? 'true' : 'false',
              onClick: () => setListFilter('all'),
            }, `全部 (${projects.length})`),
            h('button', {
              type: 'button',
              className: 'f10-pill',
              'aria-pressed': listFilter === 'active' ? 'true' : 'false',
              onClick: () => setListFilter('active'),
            }, `运行中 (${activeAppCount})`),
            h('button', {
              type: 'button',
              className: 'f10-pill',
              'aria-pressed': listFilter === 'issue' ? 'true' : 'false',
              onClick: () => setListFilter('issue'),
            }, `异常/冲突 (${issueAppCount})`)),
          h('div', { className: 'f10-search' },
            icon('search'),
            h('input', {
              type: 'search',
              'aria-label': '搜索文件夹或应用',
              placeholder: '搜文件夹、F9/F10/前端、端口或库…',
              value: listSearch,
              onChange: event => setListSearch(event.target.value),
            }))),
        h('div', { className: 'f10-list f10-scroller' },
          visibleFolderEntries.length ? visibleFolderEntries.map(({ folder, apps, totalActive }) => {
            const fKey = normKey(folder.path)
            const isFolderSelected = effectiveViewMode === 'folder' && activeFolderObj && normKey(activeFolderObj.path) === fKey
            const manual = expandedMap[fKey]
            const isExpanded = listSearch.trim()
              ? true
              : (manual !== undefined ? manual : true)

            const f10Pair = resolveF10FrontendPair(folder.apps)
            const canPairStart = Boolean(f10Pair && (!f10Pair.backend.runtime?.active || !f10Pair.frontend.runtime?.active))
            const pairDisabled = busy
              || f10Pair?.backend.runtime?.status === 'stopping'
              || f10Pair?.frontend.runtime?.status === 'stopping'
              || Boolean(f10Pair?.frontend.runtime?.installing)

            return h('div', {
              key: folder.path,
              className: 'f10-folder-box',
              'data-selected': isFolderSelected ? 'true' : 'false',
            },
            h('div', { className: 'f10-folder-head' },
              h('button', {
                type: 'button',
                className: 'f10-folder-caret',
                'data-open': isExpanded ? 'true' : 'false',
                'aria-label': isExpanded ? '收起子应用' : '展开子应用',
                onClick: event => {
                  event.stopPropagation()
                  setExpandedMap(prev => ({ ...prev, [fKey]: !isExpanded }))
                },
              }, icon('chevron')),
              h('button', {
                type: 'button',
                className: 'f10-folder-main',
                title: `查看「${folder.name}」全局总览 (${folder.path})`,
                onClick: () => selectFolderView(folder),
              },
              icon('folder'),
              h('span', { className: 'f10-folder-name' }, folder.name),
              h('span', { className: 'f10-folder-count' }, `${apps.length} 应用`),
              totalActive > 0 ? h('span', { className: 'f10-badge f10-badge--ok' }, `${totalActive} 运行`) : null),
              h('div', { className: 'f10-folder-actions' },
                canPairStart ? h('button', {
                  type: 'button',
                  className: 'f10-mini-btn f10-mini-btn--start',
                  disabled: pairDisabled,
                  title: (f10Pair.backend.runtime?.active || f10Pair.frontend.runtime?.active)
                    ? `补启同组未启动服务 (${f10Pair.backend.name} + ${f10Pair.frontend.name})`
                    : `并行启动 F10 后端与前端 (${f10Pair.backend.name} + ${f10Pair.frontend.name})`,
                  onClick: event => {
                    event.stopPropagation()
                    void startF10Pair(f10Pair.backend, f10Pair.frontend)
                  },
                }, '联启') : null,
                totalActive > 0 ? h('button', {
                  type: 'button',
                  className: 'f10-mini-btn f10-mini-btn--stop',
                  disabled: busy,
                  title: '停止该文件夹下所有运行中服务',
                  onClick: event => {
                    event.stopPropagation()
                    void stopFolderApps(folder)
                  },
                }, '全停') : null,
                !sessionId ? h('button', {
                  type: 'button',
                  className: 'f10-folder-del',
                  disabled: busy || totalActive > 0,
                  'aria-label': `移出文件夹 ${folder.name}`,
                  title: totalActive > 0
                    ? '该文件夹有运行中服务，请先停止后再移出'
                    : '从列表移出整个文件夹（不删除本地文件）',
                  onClick: event => {
                    event.stopPropagation()
                    setPendingRemoveFolder({
                      path: folder.path,
                      name: folder.name,
                      appCount: folder.apps.length,
                      source: folder.source,
                    })
                  },
                }, icon('trash')) : null)),
            isExpanded ? h('div', { className: 'f10-folder-apps' },
              apps.map(app => renderAppRow(app, { folder }))) : null)
          }) : h('div', { className: 'f10-empty', style: { padding: '14px 8px', textAlign: 'center' } },
            !data && !connectionError ? '正在扫描工作区…' : projects.length ? '没有匹配的文件夹或应用。'
              : (hiddenTotal ? '当前列表已清理，可点击上方「清理」恢复或「+ 添加」。' : '当前范围内未发现 F10、F9 或前端工程。'))),
        toast?.placement === 'sidebar' ? h('div', { className: 'f10-side-undo', role: 'status' },
          h('div', { className: 'f10-side-undo-text' },
            h('div', { className: 'f10-side-undo-title', title: toast.title }, toast.title),
            toast.message ? h('div', { className: 'f10-side-undo-sub' }, toast.message) : null),
          toast.undo ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            onClick: () => { void toast.undo() },
          }, '撤销') : null,
          h('button', {
            type: 'button',
            className: 'f10-mini-btn f10-mini-btn--ghost',
            title: '关闭提示',
            onClick: () => setToast(null),
          }, '×')) : null,
        h('footer', { className: 'f10-mon', 'aria-label': '运行资源与端口摘要' },
          h('div', {
            className: 'f10-mon-res f10-tabular',
            title: `${resourceSummaryTitle}，点击右侧查看详细监控与端口排查`,
          },
          h('span', {
            className: 'f10-mon-pill' + (cpuTone === 'bad' ? ' f10-mon-pill--bad' : cpuTone === 'warn' ? ' f10-mon-pill--warn' : ''),
          }, cpuTone === 'ok' ? `CPU ${cpuPct}%` : `CPU ${cpuPct}% 高`),
          h('span', {
            className: 'f10-mon-pill' + (memTone === 'bad' ? ' f10-mon-pill--bad' : memTone === 'warn' ? ' f10-mon-pill--warn' : ''),
          }, memTone === 'ok' ? `内存 ${memPct}%` : `内存 ${memPct}% 高`)),
          h('button', {
            type: 'button',
            className: 'f10-mon-trigger' + (conflictPorts.length ? ' f10-mon-trigger--warn' : ''),
            title: '打开运行监控与端口排查面板',
            onClick: () => openMonitorModal(),
          }, conflictPorts.length
            ? `端口冲突 (${conflictPorts.length})`
            : (activeOrFailed.length || usedPorts.length)
              ? `监控 (${activeServiceCount}运·${usedPorts.length}占${failedServiceCount ? `·${failedServiceCount}失败` : ''})`
              : '端口排查'))) : null

      const sidebar = inDebugMode ? debugSidebar : appSidebar

      let mainContent
      if (effectiveViewMode === 'empty') {
        let hint = '正在扫描 F10 / F9 / 前端工程…'
        if (connectionError) hint = '连接 DSH 服务失败'
        else if (data) hint = sessionId
          ? '当前会话目录及子目录未找到 F10 (Gradle)、F9 (Maven/Tomcat7) 或 Web 前端工程。'
          : (hiddenTotal ? '当前列表项目已全部清理移出。' : '已登记的工作区中暂未找到 F10、F9 或 Web 前端工程。')
        mainContent = h('div', { className: 'f10-main' },
          h('div', { className: 'f10-empty-panel' },
            h('div', { style: { fontSize: '15px', fontWeight: 700 } }, hint),
            !sessionId ? h('div', { style: { color: 'var(--f10-faint)', fontSize: '12px' } },
              hiddenTotal
                ? `有 ${hiddenTotal} 项已清理隐藏的文件夹或应用可随时恢复，也可通过「+ 添加」直接加入本地文件夹。`
                : '请在 DSH 侧栏登记工作区或点击左上角「+ 添加」选择本地项目文件夹后点击刷新。') : null,
            connectionError ? h('div', { className: 'f10-notice f10-notice--error', role: 'alert' }, connectionError) : null,
            h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
              !sessionId ? h('button', {
                type: 'button', className: 'f10-btn f10-btn--primary',
                onClick: () => { setModalError(''); setModalMode('add') },
              }, '+ 添加文件夹') : null,
              !sessionId && hiddenTotal > 0 ? h('button', {
                type: 'button', className: 'f10-btn',
                onClick: () => { setModalError(''); setCleanChecked({}); setModalMode('clean') },
              }, `恢复已清理 (${hiddenTotal})`) : null,
              h('button', { type: 'button', className: 'f10-btn', onClick: () => openSettingsModal('') }, icon('settings'), '环境配置'),
              h('button', { type: 'button', className: 'f10-btn', onClick: triggerRefresh }, icon('refresh'), '重新扫描'))))
      } else if (effectiveViewMode === 'folder' && activeFolderObj) {
        const folder = activeFolderObj
        const folderActiveApps = folder.apps.filter(a => a.runtime?.active)
        const folderEvents = folder.events || []
        const folderPair = resolveF10FrontendPair(folder.apps)
        const canFolderPairStart = Boolean(folderPair && (!folderPair.backend.runtime?.active || !folderPair.frontend.runtime?.active))
        const folderPairDisabled = busy
          || folderPair?.backend.runtime?.status === 'stopping'
          || folderPair?.frontend.runtime?.status === 'stopping'
          || Boolean(folderPair?.frontend.runtime?.installing)
        const sortedFolderApps = folder.apps.slice().sort((a, b) => {
          const aOrder = a.framework === 'frontend' ? 1 : 0
          const bOrder = b.framework === 'frontend' ? 1 : 0
          if (aOrder !== bOrder) return aOrder - bOrder
          return `${a.subPath || ''} ${a.name}`.localeCompare(`${b.subPath || ''} ${b.name}`)
        })

        mainContent = h('div', { className: 'f10-main' },
          showSidebar ? h('div', { className: 'f10-mobile-bar' },
            h('button', {
              type: 'button', className: 'f10-btn f10-btn--sm',
              onClick: () => setMobileListOpen(open => !open),
            }, mobileListOpen ? '收起列表' : `切换文件夹 (${assembledFolders.length} · ${activeAppCount} 运行中)`),
            h('button', { type: 'button', className: 'f10-btn f10-btn--sm', onClick: triggerRefresh }, icon('refresh'), '刷新')) : null,

          h('header', { className: 'f10-head' },
            h('div', { className: 'f10-head-row' },
              h('div', { className: 'f10-head-info' },
                h('div', { className: 'f10-head-title' },
                  h('span', { className: 'f10-badge f10-badge--accent' }, icon('folder'), '项目全局总览'),
                  h('h2', null, folder.name),
                  h('span', { className: 'f10-badge' }, `共 ${folder.apps.length} 个应用`),
                  folderActiveApps.length > 0
                    ? h('span', { className: 'f10-badge f10-badge--ok' }, `${folderActiveApps.length} 个运行中`)
                    : h('span', { className: 'f10-badge' }, '全部未启动')),
                h('div', { className: 'f10-path', title: folder.path }, folder.path)),
              h('div', { className: 'f10-head-actions' },
                canFolderPairStart ? h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--primary',
                  disabled: folderPairDisabled,
                  title: '并行启动 F10 后端与前端开发服务',
                  onClick: () => void startF10Pair(folderPair.backend, folderPair.frontend, { stayInFolder: true }),
                }, icon('play'), '前后端一起启动') : null,
                folderActiveApps.length > 0 ? h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--danger',
                  disabled: busy,
                  onClick: () => void stopFolderApps(folder),
                }, icon('stop'), '全部停止') : null,
                !sessionId ? h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--danger',
                  disabled: busy || folderActiveApps.length > 0,
                  title: folderActiveApps.length > 0
                    ? '该文件夹有运行中服务，请先停止后再移出'
                    : '从列表移出该文件夹（不删除本地文件）',
                  onClick: () => setPendingRemoveFolder({
                    path: folder.path,
                    name: folder.name,
                    appCount: folder.apps.length,
                    source: folder.source,
                  }),
                }, icon('trash'), '移出文件夹') : null)),
            h('div', { className: 'f10-notice f10-notice--info' },
              '按系统依赖顺序逐个启动下方应用；启动就绪后可直接点击「打开访问 ↗」，或点击应用名称查看详细日志与配置。'),
            (actionError || connectionError) ? h('div', { role: 'alert', className: 'f10-notice f10-notice--error' }, actionError || connectionError) : null),

          h('div', { className: 'f10-body f10-body--scroll' },
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              sortedFolderApps.map((app, index) => {
                const rt = app.runtime || { status: 'idle', active: false }
                const isAct = Boolean(rt.active)
                const isRun = rt.status === 'running'
                const isFe = app.framework === 'frontend'
                const fePref = isFe ? resolveProjectFrontendPref(app.directory, app.port) : null
                const displayAppPort = isFe ? (isAct && rt.port ? rt.port : (fePref.preferredPort ?? app.port)) : app.port
                const needDeps = isFe && (!app.web?.depsInstalled || rt.missingDeps)
                const installing = Boolean(rt.installing)
                const customPath = readPrefs().projectPrefs?.[app.directory]?.customVisitPath || ''
                const visitUrl = resolveEffectiveUrl(app, rt, customPath)
                const matchedSibPort = isFe ? app.web?.matchedBackendPort : null
                const proxyBad = isFe && app.web?.proxyMismatch && matchedSibPort

                return h('div', { key: app.directory, className: 'f10-ov-card' },
                  h('div', { className: 'f10-ov-info' },
                    h('div', { className: 'f10-ov-title' },
                      h('span', { style: { font: '12px Consolas,monospace', color: 'var(--f10-faint)' } }, `${index + 1}.`),
                      h('span', { className: 'f10-dot', 'data-state': rt.status }),
                      h('button', {
                        type: 'button',
                        className: 'f10-ov-name',
                        onClick: () => selectApp(app, 'logs'),
                      }, app.name),
                      h('span', { className: 'f10-badge ' + frameworkBadgeClass(app.framework) }, frameworkLabels[app.framework] || 'F10'),
                      app.subPath ? h('span', { className: 'f10-badge' }, app.subPath) : null,
                      h('span', { className: 'f10-status' }, states[rt.status] || rt.status)),
                    rt.startupMessage ? h('div', { className: 'f10-cfg-sub', role: 'status' }, rt.startupMessage) : null,
                    h('div', { className: 'f10-chips' },
                      h('span', { className: 'f10-chip' }, `:${displayAppPort ?? '?'}`),
                      visitUrl ? h('span', { className: 'f10-chip' }, visitUrl + (customPath ? '（自定义）' : '')) : null,
                      !isFe && app.dbSummary?.label ? h('span', { className: 'f10-chip' }, icon('db'), app.dbSummary.label) : null,
                      app.framework === 'f9' && app.maven?.relatedModules?.length > 0
                        ? h('span', { className: 'f10-chip' }, `关联 ${app.maven.relatedModules.length} 模块`) : null,
                      isFe ? h('span', { className: 'f10-chip' }, `${app.web?.packageManager || 'pnpm'} · ${app.web?.bundler || 'vite'}`) : null,
                      needDeps && !isAct ? h('span', { className: 'f10-badge f10-badge--warn' }, '未安装依赖') : null,
                      fePref?.mismatch ? h('span', { className: 'f10-badge f10-badge--warn' },
                        `本地覆盖 :${fePref.savedPort} ≠ 工程 :${fePref.discoveredPort}`) : null,
                      fePref?.mismatch ? h('button', {
                        type: 'button',
                        className: 'f10-btn f10-btn--sm',
                        onClick: () => resetFrontendPortOverride(app),
                      }, `切回 :${fePref.discoveredPort}`) : null,
                      isFe && app.portDiagnostic && !fePref?.locked ? h('span', {
                        className: 'f10-badge f10-badge--warn',
                        title: app.portDiagnostic,
                      }, '端口配置无效') : null,
                      proxyBad ? h('span', { className: 'f10-badge f10-badge--warn' }, `代理指向 ${app.web.backendServerUrl}（同组 :${matchedSibPort}）`) : null)),
                  h('div', { className: 'f10-ov-actions' },
                    isRun && visitUrl ? h('a', {
                      className: 'f10-btn f10-btn--sm f10-btn--success',
                      href: visitUrl,
                      target: '_blank',
                      rel: 'noopener noreferrer',
                    }, icon('external'), '打开访问 ↗') : null,
                    !isAct && needDeps ? h('button', {
                      type: 'button',
                      className: 'f10-btn f10-btn--sm f10-btn--primary',
                      disabled: busy || installing,
                      onClick: () => { void act('install', { project: app, openLogs: true }) },
                    }, icon('download'), installing ? '安装中…' : `安装依赖 (${app.web?.packageManager || 'pnpm'})`) : null,
                    !isAct ? h('button', {
                      type: 'button',
                      className: 'f10-btn f10-btn--sm' + (needDeps ? '' : ' f10-btn--primary'),
                      disabled: busy || installing || (app.framework === 'f9' && Boolean(rt.compiling || pendingF9BuildModes[app.directory])),
                      onClick: () => { void act('start', { project: app }) },
                    }, icon('play'), '启动') : null,
                    isAct ? h('button', {
                      type: 'button',
                      className: 'f10-btn f10-btn--sm',
                      disabled: busy || rt.status === 'stopping' || (app.framework === 'f9' && Boolean(rt.compiling || pendingF9BuildModes[app.directory])),
                      onClick: () => { void act('restart', { project: app }) },
                    }, icon('restart'), '重启') : null,
                    isAct ? h('button', {
                      type: 'button',
                      className: 'f10-btn f10-btn--sm f10-btn--danger',
                      disabled: busy || rt.status === 'stopping',
                      onClick: () => { void act('stop', { project: app }) },
                    }, icon('stop'), '停止') : null,
                    h('button', {
                      type: 'button',
                      className: 'f10-btn f10-btn--sm',
                      onClick: () => selectApp(app, 'logs'),
                    }, '日志/配置')))
              })),

            h('section', { className: 'f10-events-card' },
              h('div', { className: 'f10-events-head' },
                h('span', { className: 'f10-cfg-title' }, `本文件夹实时动态 (${folderEvents.length})`),
                h('span', { className: 'f10-cfg-sub' }, '最近运行与启停状态汇总')),
              h('div', { className: 'f10-events-list' },
                folderEvents.length ? folderEvents.map(ev => h('div', { key: ev.id, className: 'f10-event-row' },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0 } },
                    h('span', { style: { color: 'var(--f10-faint)' } }, formatIsoTime(ev.time)),
                    h('span', { className: 'f10-badge ' + frameworkBadgeClass(ev.framework) }, frameworkLabels[ev.framework] || 'F10'),
                    h('strong', null, ev.appName),
                    h('span', {
                      style: {
                        color: ev.level === 'error' ? 'var(--f10-bad)' : ev.level === 'ok' ? 'var(--f10-ok)' : ev.level === 'warn' ? 'var(--f10-warn)' : 'var(--f10-ink)',
                      },
                    }, ev.text)),
                  h('button', {
                    type: 'button',
                    className: 'f10-mini-btn f10-mini-btn--ghost',
                    onClick: () => {
                      const targetApp = folder.apps.find(a => a.directory === ev.appDir)
                      if (targetApp) selectApp(targetApp, 'logs')
                    },
                  }, '看日志'))) : h('span', { className: 'f10-empty' }, '在上方点击任意应用的「启动」后，此处会汇总实时状态动态。')))))
      } else {
        const isF9 = project.framework === 'f9'
        const isFe = project.framework === 'frontend'
        const jvmMemoryDirty = isF9 && writeF9MemoryForm(jvmMemoryForm) !== jvmMemoryForm.saved
        const memoryAdvice = isF9 ? runtime?.jvmMemoryAdvice : null
        const memoryDraft = memoryAdvice ? readF9MemoryForm(writeF9MemoryForm(jvmMemoryForm)).values : {}
        const adviceFields = memoryAdvice ? JVM_MEMORY_FIELDS.filter(field =>
          Number(memoryAdvice.options?.[field.key]) > Number(memoryDraft[field.key] || 0)) : []
        const memoryAvailable = Number.isFinite(systemMetrics?.memFreeBytes)
        const enoughMemory = memoryAvailable && systemMetrics.memFreeBytes >= memoryAdvice?.minFreeMb * (1024 ** 2)
        const jrebelForRun = isF9 && appActive && Boolean(runtime?.jrebel)
        const jrebelReady = jrebelForRun && Boolean(runtime?.hotloadReady)
        const jrebelModules = jrebelForRun ? (runtime.jrebelModules || []) : []
        const monitoredModules = jrebelModules.filter(module => module.monitored).length
        const jrebelNeedsRestart = isF9 && appActive && jrebelInput && !jrebelForRun
        const jrebelRestartHint = '当前进程未挂载 JRebel，重启后可热编译'
        const showHotCompile = appActive && appStatus !== 'stopping' && (!isF9 || jrebelForRun || jrebelNeedsRestart)
        const javaChangesPending = jrebelForRun && runtime.javaChangesPending
        const hotCompileLabel = runtime?.compiling && !jrebelNeedsRestart
          ? '编译中…'
          : javaChangesPending ? '热编译 · 有改动' : '热编译'
        const hotCompileDisabled = jrebelNeedsRestart || Boolean(runtime?.compiling)
        let jrebelLabel = ''
        if (jrebelReady) {
          jrebelLabel = 'JRebel 就绪' + (runtime.hotloadCount ? ` (${runtime.hotloadCount})` : '')
        } else if (jrebelForRun) {
          jrebelLabel = 'JRebel 等待热加载就绪'
        } else if (isF9 && jrebelInput) {
          jrebelLabel = jrebelNeedsRestart ? 'JRebel · 重启后启用' : 'JRebel · 下次启动启用'
        }
        const f9SourceModules = f9Modules.filter(item => item.packaging !== 'pom')
        const mavenMenuOpen = mavenMenuFor === project.directory
        const mavenActionsDisabled = busy || pendingSelection || f9Building || appStatus === 'stopping'
        const detectedTc = project.maven?.toolchain || {}
        const effectiveJavaHome = javaHomeInput.trim() || detectedTc.javaHome || ''
        const effectiveMavenBin = mavenBinInput.trim() || detectedTc.mavenBin || ''
        const missingF9Toolchain = isF9 && (!effectiveJavaHome || !effectiveMavenBin)
        const f10Tc = project.f10?.toolchain || {}
        const missingF10Gradle = !isFe && !isF9 && !(f10Tc.gradleLauncher || envSummary?.f10?.gradleOk)
        const missingF10Java = !isFe && !isF9 && !(f10Tc.javaHome || envSummary?.f10?.javaOk)
        const fePm = isFe ? (project.web?.packageManager || 'pnpm') : (project.frontend?.packageManager || '')
        const missingFeLauncher = Boolean(fePm && envSummary?.frontend && !envSummary.frontend[fePm + 'Ok'])
        const needFrontendInstall = isFe && (!project.web?.depsInstalled || runtime?.missingDeps)
        const frontendInstalling = Boolean(runtime?.installing)

        const displayedProfile = isF9 ? mavenProfile : (appActive ? (runtime?.profile || '') : profile)
        const btn = (label, action, disabled, className, glyph, title = '') => h('button', {
          type: 'button',
          title: title || undefined,
          className: 'f10-btn' + (className ? ' ' + className : ''),
          disabled: busy || pendingSelection || disabled || (f9Building && ['start', 'restart', 'sync-modules'].includes(action)),
          onClick: event => {
            event.stopPropagation()
            void act(action, { openLogs: action !== 'clear-logs' && action !== 'stop' })
          },
        }, icon(glyph), h('span', null, label))

        function renderMavenMenu() {
          const item = (glyph, label, desc, execute, { disabled = false, badge = '', title = '' } = {}) => {
            const isDisabled = disabled || mavenActionsDisabled
            return h('button', {
              type: 'button', role: 'menuitem', tabIndex: -1,
              'aria-disabled': isDisabled, title: title || undefined,
              onClick: () => {
                if (isDisabled) return
                setMavenMenuFor('')
                mavenButtonRef.current?.focus()
                execute()
              },
            },
            h('span', { className: 'f10-maven-item-icon', 'aria-hidden': true }, icon(glyph)),
            h('span', { className: 'f10-maven-item-body' },
              h('span', { className: 'f10-maven-item-title' }, label),
              h('span', { className: 'f10-maven-item-desc' }, desc)),
            isDisabled && badge
              ? h('span', { className: 'f10-maven-item-badge' }, badge)
              : h('span', { className: 'f10-maven-item-arrow', 'aria-hidden': true }, '›'))
          }
          const refresh = action => () => void act(action, { updateSnapshots: true, openLogs: true })
          const openMavenMenu = () => {
            const btnRect = mavenButtonRef.current?.getBoundingClientRect?.()
            const mainRect = mavenButtonRef.current?.closest?.('.f10-main')?.getBoundingClientRect?.()
            const leftSpace = btnRect ? (btnRect.right - (mainRect ? mainRect.left : 0)) : 320
            setMavenMenuAlignLeft(leftSpace < 300)
            setMavenMenuFor(project.directory)
          }
          return h('div', {
            className: 'f10-maven-actions', ref: mavenActionsRef,
            onBlur: event => {
              if (!event.currentTarget.contains(event.relatedTarget)) setMavenMenuFor('')
            },
          },
          h('button', {
            type: 'button', className: 'f10-btn', ref: mavenButtonRef, disabled: mavenActionsDisabled,
            title: '依赖刷新与清理重编操作',
            'aria-haspopup': 'menu', 'aria-expanded': mavenMenuOpen, 'aria-controls': mavenMenuOpen ? 'f10-maven-menu' : undefined,
            onClick: () => {
              if (mavenMenuOpen) setMavenMenuFor('')
              else openMavenMenu()
            },
            onKeyDown: event => {
              if (event.key !== 'ArrowDown') return
              event.preventDefault()
              if (mavenMenuOpen) mavenActionsRef.current?.querySelector('[role="menuitem"]')?.focus()
              else openMavenMenu()
            },
          }, icon('pkg'), h('span', null, f9BuildMode === 'clean' ? '重建中…' : '依赖与重建 ▾')),
          mavenMenuOpen ? h('div', {
            id: 'f10-maven-menu', role: 'menu', 'aria-label': '依赖与重建操作',
            className: 'f10-maven-menu' + (mavenMenuAlignLeft ? ' f10-maven-menu--left' : ''),
            onKeyDown: event => {
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
              event.preventDefault()
              const items = Array.from(event.currentTarget.querySelectorAll('[role="menuitem"]'))
              const index = items.indexOf(event.target)
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
                : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
              items[next]?.focus()
            },
          },
          item('trash', '清理缓存并重编…', '清旧编译缓存（不删源码），切分支或报错时用', () => setCleanDialog({
            directory: project.directory, name: project.name, modules: f9Modules,
            profile: mavenProfile, profileLabel: mavenProfile || project.defaultProfile, updateSnapshots: false,
          }), {
            disabled: appActive,
            badge: appActive ? '需先停止服务' : '',
            title: appActive ? '需先停止服务，才能清理缓存并重编' : '清理旧的编译缓存（target 目录）并重新编译，不会删除源码',
          }),
          h('div', { className: 'f10-maven-sep', role: 'separator' }),
          f9Modules.length ? item('download', '拉取最新依赖并同步模块', '强制联网检查远程新包，再同步关联模块', refresh('sync-modules'), {
            title: '强制向远端仓库检查更新（Maven -U）并同步关联模块',
          }) : null,
          item(
            appActive ? 'restart' : 'play',
            appActive ? '拉取最新依赖并重启' : '拉取最新依赖并启动',
            appActive ? '强制联网检查远程新包后再重启服务' : '强制联网检查远程新包后再启动服务',
            refresh(appActive ? 'restart' : 'start'),
            { title: appActive ? '强制向远端仓库检查更新（Maven -U）后重启' : '强制向远端仓库检查更新（Maven -U）后启动' },
          )) : null)
        }

        const fallbackConfigFiles = isFe
          ? [{ id: project.web?.viteConfigFile || 'package.json', label: '前端配置', sensitive: false }]
          : [{ id: 'jdbc.properties', label: '数据库配置', sensitive: true }]
        const configFiles = (configData?.framework === project.framework && configData?.files)
          ? configData.files
          : (data?.configFilesMap?.[project.framework] || fallbackConfigFiles)
        const currentRawMeta = configFiles.find(f => f.id === rawFileId)
        const activeCustomPath = readPrefs().projectPrefs?.[project.directory]?.customVisitPath || ''
        const activeFePref = isFe ? resolveProjectFrontendPref(project.directory, project.port) : null
        const effectiveDetailPort = isFe
          ? (appActive && runtime?.port ? runtime.port : (activeFePref.preferredPort ?? project.port))
          : project.port
        const effectiveUrl = resolveEffectiveUrl(project, runtime, getCustomVisitPath(project.directory))
        const headVisitUrl = resolveEffectiveUrl(project, runtime, activeCustomPath)
        const siblingBackend = isFe ? findSiblingBackendForFrontend(project) : null
        const matchedSibPort = isFe ? (project.web?.matchedBackendPort || siblingBackend?.port) : null
        const proxyBad = isFe && project.web?.proxyMismatch && matchedSibPort

        if (inDebugMode) {
          const dbg = dbgStateView
          const bps = dbgBps
          const bpByClassLine = new Set(bps.map(bp => `${bp.className}:${bp.line}`))
          const pausedLoc = dbg.paused ? dbg.location : null
          const activeFrameIdx = Number.isInteger(dbg.activeFrameIndex) ? dbg.activeFrameIndex : 0
          const activeFrame = (dbg.frames || [])[activeFrameIdx] || null
          const pausedMatchesOpen = Boolean(
            pausedLoc && openSource && !openSource.notFound
            && (openSource.fqcn === pausedLoc.className
              || String(pausedLoc.className || '').startsWith(openSource.fqcn + '$')
              || (pausedLoc.sourceFile?.relativePath && pausedLoc.sourceFile.relativePath === openSource.relativePath)),
          )
          const activeFrameMatchesOpen = Boolean(
            dbg.paused && openSource && !openSource.notFound && (
              (activeFrame && (
                openSource.fqcn === activeFrame.className
                || String(activeFrame.className || '').startsWith(openSource.fqcn + '$')
                || (activeFrame.file && (openSource.relativePath === activeFrame.file || openSource.relativePath?.endsWith('/' + activeFrame.file)))
              ))
              || (activeFrameIdx === 0 && pausedMatchesOpen)
            ),
          )
          const activeHighlightLine = (activeFrameMatchesOpen && activeFrame?.line)
            ? activeFrame.line
            : (pausedMatchesOpen && activeFrameIdx === 0 ? (pausedLoc?.line || 0) : 0)
          const dbgLocalsMap = new Map()
          for (const item of dbg.locals || []) {
            if (item?.name) dbgLocalsMap.set(item.name, item.value)
          }
          const handleCodeMouseOver = event => {
            if (!dbg.paused) return
            const target = event.target?.closest?.('.f10-j-id[data-expr]')
            if (!target) return
            if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current)
            if (hoverAnchorElRef.current === target && hoverInspect) return
            hoverAnchorElRef.current = target
            if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
            hoverTimerRef.current = setTimeout(() => {
              const expr = target.getAttribute?.('data-expr')
              const rect = target.getBoundingClientRect?.()
              if (expr && rect) void openInspectPopup(expr, rect, { silentOnError: true })
            }, 260)
          }
          const handleCodeMouseOut = event => {
            const related = event.relatedTarget
            if (related?.closest?.('.f10-dbg-pop')) return
            if (related && hoverAnchorElRef.current?.contains?.(related)) return
            if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
            hoverAnchorElRef.current = null
            if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current)
            hoverCloseTimerRef.current = setTimeout(() => setHoverInspect(null), 220)
          }
          const handleCodeMouseUp = () => {
            if (!dbg.paused) return
            const sel = typeof window !== 'undefined' ? window.getSelection?.() : null
            if (!sel || sel.isCollapsed) return
            const selText = String(sel.toString() || '').trim()
            if (!selText || selText.length > 120 || /[\r\n;]/.test(selText) || !/[A-Za-z_$]/.test(selText)) return
            const range = sel.rangeCount > 0 ? sel.getRangeAt(0) : null
            const rect = range?.getBoundingClientRect?.()
            if (rect) void openInspectPopup(selText, rect, { silentOnError: false })
          }
          const findNeedle = codeSearchOpen ? codeSearchQuery.trim().toLowerCase() : ''
          const matchingLineNos = []
          if (findNeedle && openSource?.lines?.length) {
            for (let i = 0; i < openSource.lines.length; i++) {
              if (openSource.lines[i].toLowerCase().includes(findNeedle)) matchingLineNos.push(i + 1)
            }
          }
          const safeMatchIdx = matchingLineNos.length ? ((codeMatchIdx % matchingLineNos.length) + matchingLineNos.length) % matchingLineNos.length : 0
          const activeFindLine = matchingLineNos.length ? matchingLineNos[safeMatchIdx] : 0

          function jumpToFindOffset(delta) {
            if (!matchingLineNos.length) return
            const nextIdx = ((safeMatchIdx + delta) % matchingLineNos.length + matchingLineNos.length) % matchingLineNos.length
            setCodeMatchIdx(nextIdx)
            const targetLine = matchingLineNos[nextIdx]
            setTimeout(() => {
              const el = codeViewRef.current?.querySelector(`[data-line="${targetLine}"]`)
              if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' })
            }, 10)
          }

          mainContent = h('div', { className: 'f10-main' },
            hasSidebar ? h('div', { className: 'f10-mobile-bar' },
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                onClick: () => setMobileListOpen(open => !open),
              }, mobileListOpen ? '收起源码树' : `源码树 (${sourceTree.rootCount || sourceFiles.rootCount || 0} 模块)`),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                onClick: () => setActiveTab('logs'),
              }, icon('back'), '退出调试')) : null,

            h('header', { className: 'f10-dbg-topbar' },
              h('div', { className: 'f10-dbg-topbar-left' },
                h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm',
                  title: '退出调试模式，返回运行日志与常规面板',
                  onClick: () => { setActiveTab('logs'); setMobileListOpen(false) },
                }, icon('back'), '退出调试'),
                h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm',
                  title: sidebarCollapsed ? '展开左侧工程源码树' : '收起左侧源码树，代码全屏显示',
                  onClick: () => setSidebarCollapsed(c => !c),
                }, icon('panelLeft'), sidebarCollapsed ? '展开源码树' : '收起树'),
                h('span', { className: 'f10-badge ' + frameworkBadgeClass(project.framework) }, frameworkLabels[project.framework] || 'F10'),
                h('span', { className: 'f10-dbg-topbar-title', title: project.directory }, project.name || project.displayName),
                h('span', { className: 'f10-status', role: 'status' },
                  h('span', { className: 'f10-dot', 'data-state': appStatus }),
                  dbg.paused ? `暂停 (${dbg.thread || 'thread'})`
                    : dbg.connected ? `已挂载 :${dbg.debugPort || runtime?.debugPort}`
                      : (states[appStatus] || appStatus))),

              h('div', { className: 'f10-dbg-actions' },
                !appActive ? h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm f10-btn--primary',
                  disabled: busy || pendingSelection || Boolean(runtime?.installing) || f9Building,
                  title: '以开启 JDWP 调试端口的方式启动后端服务',
                  onClick: () => {
                    const dbgPref = resolveProjectDebugPref(project.directory, globalDefaultDebugPort)
                    const portVal = Number(debugPortInput) || dbgPref.preferredPort
                    const autoPort = !dbgPref.locked && (!String(debugPortInput || '').trim() || portVal === globalDefaultDebugPort)
                    setDebugEnabledInput(true)
                    saveProjectPref(project.directory, { debugEnabled: true })
                    void act('start', { openLogs: false, debug: true, debugSuspend: false, debugPort: portVal, autoDebugPort: autoPort })
                  },
                }, icon('play'), '启动调试') : null,
                appActive && !runtime?.debug ? h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm f10-btn--primary',
                  disabled: busy || appStatus === 'stopping' || f9Building,
                  onClick: () => {
                    const dbgPref = resolveProjectDebugPref(project.directory, globalDefaultDebugPort)
                    const portVal = Number(debugPortInput) || dbgPref.preferredPort
                    const autoPort = !dbgPref.locked && (!String(debugPortInput || '').trim() || portVal === globalDefaultDebugPort)
                    setDebugEnabledInput(true)
                    saveProjectPref(project.directory, { debugEnabled: true })
                    void act('restart', { debug: true, debugSuspend: false, debugPort: portVal, autoDebugPort: autoPort })
                  },
                }, icon('restart'), `以调试重启 (:${debugPortInput || globalDefaultDebugPort})`) : null,
                appActive && runtime?.debugPort && !dbg.connected ? h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm f10-btn--primary',
                  disabled: debugBusy || dbg.attaching,
                  onClick: () => {
                    manualDetachedRef.current.delete(project.directory)
                    void debugAct('attach', { port: runtime.debugPort })
                  },
                }, icon('debug'), dbg.attaching ? '自动挂载中…' : `连接调试器 (:${runtime.debugPort})`) : null,
                dbg.connected ? h('div', { className: 'f10-dbg-actions' },
                  h('button', {
                    type: 'button', className: 'f10-btn f10-btn--sm f10-btn--primary',
                    disabled: debugBusy || !dbg.paused, onClick: () => { void debugAct('cont') },
                    title: `继续运行到下一个断点 (${km.cont})`,
                  }, icon('play'), `继续 (${km.contLabel})`),
                  h('button', {
                    type: 'button', className: 'f10-btn f10-btn--sm',
                    disabled: debugBusy || !dbg.paused, onClick: () => { void debugAct('next') },
                    title: `单步跳过当前行 (${km.next})`,
                  }, icon('stepOver'), `跳过 (${km.nextLabel})`),
                  h('button', {
                    type: 'button', className: 'f10-btn f10-btn--sm',
                    disabled: debugBusy || !dbg.paused, onClick: () => { void debugAct('step') },
                    title: `步入方法内部 (${km.step})`,
                  }, icon('stepInto'), `步入 (${km.stepLabel})`),
                  h('button', {
                    type: 'button', className: 'f10-btn f10-btn--sm',
                    disabled: debugBusy || !dbg.paused, onClick: () => { void debugAct('step-up') },
                    title: `跳出当前方法 (${km.stepOut})`,
                  }, icon('stepOut'), `跳出 (${km.stepOutLabel})`),
                  h('button', {
                    type: 'button', className: 'f10-btn f10-btn--sm f10-btn--danger',
                    disabled: debugBusy,
                    onClick: () => {
                      if (debugRunKey) manualDetachedRef.current.set(project.directory, debugRunKey)
                      void debugAct('detach')
                    },
                    title: '放行已暂停线程并安全断开 jdb',
                  }, icon('close'), '断开')) : null,
                h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm',
                  title: debugKeymap === 'idea'
                    ? '当前使用 IDEA 快捷键 (F7 步入 / F8 跳过 / ⇧F8 跳出 / F9 继续)，点击切换为 Eclipse (F5/F6/F7/F8)'
                    : '当前使用 Eclipse 快捷键 (F5 步入 / F6 跳过 / F7 跳出 / F8 继续)，点击切换为 IDEA (F7/F8/⇧F8/F9)',
                  onClick: () => setDebugKeymap(prev => (prev === 'idea' ? 'eclipse' : 'idea')),
                }, `键位: ${debugKeymap === 'idea' ? 'IDEA' : 'Eclipse'}`),
                showHotCompile
                  ? btn(hotCompileLabel, 'hot-compile', hotCompileDisabled, 'f10-btn--sm', 'bolt',
                    jrebelNeedsRestart ? jrebelRestartHint : '增量编译 class') : null,
                appActive ? btn('停止', 'stop', appStatus === 'stopping', 'f10-btn--sm f10-btn--danger', 'stop') : null)),

            h('div', { className: 'f10-dbg-wrap' },
              (actionError || connectionError || runtime?.error || debugError || dbg.error)
                ? h('div', { role: 'alert', className: 'f10-notice f10-notice--error' },
                  h('span', null, debugError || dbg.error || actionError || connectionError || runtime?.error)) : null,

              h('div', { className: 'f10-dbg-editor' },
                h('div', { className: 'f10-dbg-pane-head' },
                  h('div', { className: 'f10-dbg-head-left' },
                    openSource
                      ? (openSource.notFound
                        ? h('span', { style: { color: 'var(--f10-warn)' } }, `未定位本地源码：${openSource.fqcn}`)
                        : h('div', { className: 'f10-dbg-crumb', title: `${openSource.moduleName} / ${openSource.relativePath}` },
                          h('span', null, openSource.moduleName),
                          h('span', null, '›'),
                          openSource.packageName ? h('span', null, openSource.packageName) : null,
                          openSource.packageName ? h('span', null, '›') : null,
                          h('strong', null, `${openSource.className}.java`)))
                      : h('span', { style: { color: 'var(--f10-faint)', fontWeight: 500 } }, '从左侧源码树选择 Java 类，点击代码行号设断点')),
                  h('div', { className: 'f10-dbg-find' },
                    openSource && !openSource.notFound && codeSearchOpen ? h('div', { className: 'f10-dbg-find' },
                      h('input', {
                        ref: codeFindInputRef,
                        type: 'search',
                        placeholder: '页内找方法/文本…',
                        value: codeSearchQuery,
                        onChange: event => { setCodeSearchQuery(event.target.value); setCodeMatchIdx(0) },
                        onKeyDown: event => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            jumpToFindOffset(event.shiftKey ? -1 : 1)
                          } else if (event.key === 'Escape') {
                            setCodeSearchOpen(false)
                          }
                        },
                      }),
                      findNeedle ? h('span', { style: { fontSize: '11px', color: 'var(--f10-faint)', whiteSpace: 'nowrap' } },
                        matchingLineNos.length ? `${safeMatchIdx + 1}/${matchingLineNos.length}` : '0') : null,
                      h('button', {
                        type: 'button', className: 'f10-mini-btn f10-mini-btn--ghost',
                        disabled: !matchingLineNos.length, title: '上一处 (Shift+Enter)',
                        onClick: () => jumpToFindOffset(-1),
                      }, '↑'),
                      h('button', {
                        type: 'button', className: 'f10-mini-btn f10-mini-btn--ghost',
                        disabled: !matchingLineNos.length, title: '下一处 (Enter)',
                        onClick: () => jumpToFindOffset(1),
                      }, '↓'),
                      h('button', {
                        type: 'button', className: 'f10-mini-btn f10-mini-btn--ghost',
                        title: '关闭查找',
                        onClick: () => setCodeSearchOpen(false),
                      }, '×')) : null,
                    openSource && !openSource.notFound && !codeSearchOpen ? h('button', {
                      type: 'button', className: 'f10-mini-btn f10-mini-btn--ghost',
                      title: '页内查找方法或文本 (Ctrl+F)',
                      onClick: () => {
                        setCodeSearchOpen(true)
                        setTimeout(() => codeFindInputRef.current?.focus(), 20)
                      },
                    }, icon('search'), '查找') : null,
                    pausedLoc && !pausedMatchesOpen ? h('button', {
                      type: 'button',
                      className: 'f10-mini-btn f10-mini-btn--start',
                      onClick: () => {
                        if (pausedLoc.sourceFile?.relativePath) {
                          void openSourceFile(project, pausedLoc.sourceFile.moduleName || '', pausedLoc.sourceFile.relativePath, pausedLoc.line || 0)
                        } else {
                          void openSourceLocation(project, pausedLoc.className, dbg.frames?.[0]?.file || '', pausedLoc.line || 0)
                        }
                      },
                    }, `跳回暂停行 (:${pausedLoc.line})`) : null)),
                sourceLoading ? h('div', { style: { padding: '16px', color: 'var(--f10-faint)' } }, '正在读取源码…')
                  : (!openSource ? h('div', { style: { padding: '24px 28px', color: 'var(--f10-faint)', fontSize: '12.5px', lineHeight: 1.9 } },
                    h('div', { style: { fontWeight: 700, color: 'var(--f10-ink)', marginBottom: '6px' } }, '二级沉浸式源码断点工作区：'),
                    h('div', null, '1. 左侧已切换为本工程源码树，可按「模块 → 包 → 类」展开，或直接输入类名全工程搜索；'),
                    h('div', null, '2. 点击左侧代码行号打红点设断点（支持启动前预设；按 Ctrl+F 可快速页内定位方法）；'),
                    h('div', null, '3. 点顶部「启动调试」并访问接口触发断点后，下方调试抽屉自动展开；'),
                    h('div', null, '4. 暂停时可左右对照调用栈与变量、直接表达式求值，支持快捷键 F7(步入) / F8(跳过) / F9(继续)。'))
                    : (openSource.notFound ? h('div', { style: { padding: '18px', color: 'var(--f10-warn)', fontSize: '12.5px' } },
                      `当前暂停在 ${openSource.fqcn} (${openSource.file || ''})，未在本工程及其关联源码模块中找到对应 .java 文件（可能位于第三方 JAR 包中），请点击顶部「跳出 / 跳过」或展开下方调用栈选择本工程栈帧。`)
                      : h('div', {
                        className: 'f10-dbg-code' + (dbg.paused ? ' f10-dbg-code--paused' : ''),
                        ref: codeViewRef,
                        onMouseOver: handleCodeMouseOver,
                        onMouseOut: handleCodeMouseOut,
                        onMouseUp: handleCodeMouseUp,
                      },
                      (openSource.lines || []).map((lineText, idx) => {
                        const lineNo = idx + 1
                        const hasBp = bpByClassLine.has(`${openSource.fqcn}:${lineNo}`)
                        const isPausedLine = activeHighlightLine === lineNo
                        const isFindLine = Boolean(activeFindLine && activeFindLine === lineNo)
                        const cls = 'f10-dbg-line'
                          + (hasBp ? ' f10-dbg-line--bp' : '')
                          + (isPausedLine ? ' f10-dbg-line--paused' : '')
                          + (isFindLine ? ' f10-dbg-line--find' : '')
                        let inlineEntries = []
                        if (dbg.paused && activeFrameMatchesOpen && activeHighlightLine > 0 && dbgLocalsMap.size > 0
                          && lineNo >= Math.max(1, activeHighlightLine - 25) && lineNo <= activeHighlightLine) {
                          for (const id of extractLineIdentifiers(lineText)) {
                            if (dbgLocalsMap.has(id)) {
                              inlineEntries.push([id, dbgLocalsMap.get(id)])
                              if (inlineEntries.length >= 4) break
                            }
                          }
                        }
                        return h('div', {
                          key: lineNo,
                          'data-line': lineNo,
                          className: cls,
                        },
                        h('span', {
                          className: 'f10-dbg-gutter',
                          role: 'button',
                          title: hasBp ? `点击取消第 ${lineNo} 行断点` : `点击在第 ${lineNo} 行设置断点`,
                          onClick: event => {
                            event.stopPropagation()
                            toggleLineBreakpoint(lineNo)
                          },
                        },
                        h('span', { className: 'f10-dbg-bp-dot' }),
                        isPausedLine ? '▶' : '',
                        String(lineNo)),
                        h('span', { className: 'f10-dbg-src' }, renderJavaLine(lineText, findNeedle, { interactive: Boolean(dbg.paused) })),
                        inlineEntries.length ? h('span', {
                          className: 'f10-dbg-inline',
                          title: '点击查看详细变量值',
                          onClick: event => {
                            const rect = event.currentTarget.getBoundingClientRect?.() || { left: 120, top: 120, bottom: 140 }
                            void openInspectPopup(inlineEntries[0][0], rect, { silentOnError: false })
                          },
                        }, inlineEntries.map(([k, v]) => `${k} = ${formatInlineValue(v)}`).join(', ')) : null)
                      }))))),

              h('div', { className: 'f10-dbg-bottom' + (dbgBottomOpen ? '' : ' f10-dbg-bottom--collapsed') },
                h('div', { className: 'f10-dbg-toolhead' },
                  h('div', { className: 'f10-dbg-subtabs', role: 'tablist' },
                    h('button', {
                      type: 'button', role: 'tab', className: 'f10-dbg-subtab',
                      'aria-selected': (dbgBottomOpen && dbgBottomTab === 'debug') ? 'true' : 'false',
                      onClick: () => {
                        if (dbgBottomOpen && dbgBottomTab === 'debug') setDbgBottomOpen(false)
                        else { setDbgBottomTab('debug'); setDbgBottomOpen(true) }
                      },
                    }, '调试器', (dbg.frames || []).length ? h('span', { className: 'f10-badge' }, String(dbg.frames.length)) : null),
                    h('button', {
                      type: 'button', role: 'tab', className: 'f10-dbg-subtab',
                      'aria-selected': (dbgBottomOpen && dbgBottomTab === 'breakpoints') ? 'true' : 'false',
                      onClick: () => {
                        if (dbgBottomOpen && dbgBottomTab === 'breakpoints') setDbgBottomOpen(false)
                        else { setDbgBottomTab('breakpoints'); setDbgBottomOpen(true) }
                      },
                    }, `断点 (${bps.length})`),
                    h('button', {
                      type: 'button', role: 'tab', className: 'f10-dbg-subtab',
                      'aria-selected': (dbgBottomOpen && dbgBottomTab === 'console') ? 'true' : 'false',
                      onClick: () => {
                        if (dbgBottomOpen && dbgBottomTab === 'console') setDbgBottomOpen(false)
                        else { setDbgBottomTab('console'); setDbgBottomOpen(true) }
                      },
                    }, '控制台与快照')),
                  h('div', { className: 'f10-dbg-actions' },
                    appActive && runtime?.debugPort ? h('button', {
                      type: 'button', className: 'f10-btn f10-btn--sm',
                      disabled: debugBusy,
                      onClick: () => {
                        setDbgBottomOpen(true)
                        setDbgBottomTab('console')
                        setInspectorLogTab('dump')
                        void debugAct('thread-dump', { port: runtime.debugPort })
                      },
                      title: '使用 JDK jstack 抓取当前应用所有线程栈快照',
                    }, icon('bolt'), '线程快照') : null,
                    bps.length > 0 ? h('button', {
                      type: 'button', className: 'f10-btn f10-btn--sm',
                      disabled: debugBusy,
                      onClick: () => { void debugAct('clear-breakpoints') },
                    }, icon('trash'), `清空断点 (${bps.length})`) : null,
                    h('button', {
                      type: 'button', className: 'f10-btn f10-btn--sm',
                      onClick: () => { void copyDebugForAi() },
                      title: '复制断点、调用栈、局部变量和线程快照给 AI',
                    }, icon('copy'), '复制现场给 AI'),
                    h('button', {
                      type: 'button', className: 'f10-btn f10-btn--sm',
                      title: dbgBottomOpen ? '收起调试面板，放大代码区域' : '展开调试面板',
                      onClick: () => setDbgBottomOpen(o => !o),
                    }, dbgBottomOpen ? '▼ 收起' : '▲ 展开'))),

                dbgBottomOpen ? h('div', { className: 'f10-dbg-bottom-body' },
                  dbgBottomTab === 'debug' ? h('div', { className: 'f10-dbg-split' },
                    h('div', { className: 'f10-dbg-col' },
                      h('div', { className: 'f10-dbg-col-head' },
                        h('span', null, `调用栈 Frames (${(dbg.frames || []).length})`),
                        dbg.thread ? h('span', null, dbg.thread) : null),
                      h('div', { className: 'f10-dbg-scroll' },
                        (dbg.frames || []).length ? dbg.frames.map((fr, idx) => h('button', {
                          key: idx,
                          type: 'button',
                          className: 'f10-dbg-row-btn',
                          'data-active': activeFrameIdx === idx ? 'true' : 'false',
                          onClick: () => {
                            void openSourceLocation(project, fr.className, fr.file || '', fr.line || 0)
                            if (dbg.paused && activeFrameIdx !== idx) {
                              void debugAct('select-frame', { frameIndex: idx })
                            }
                          },
                          title: `${fr.className}.${fr.method} (${fr.file}:${fr.line})`,
                        },
                        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                          `[${fr.index}] ${fr.className.split('.').slice(-2).join('.')}.${fr.method}`),
                        h('span', { style: { color: 'var(--f10-faint)', flex: 'none' } }, `:${fr.line}`)))
                          : h('span', { style: { color: 'var(--f10-faint)' } }, dbg.connected ? '未暂停（命中断点后显示调用栈）。' : '尚未挂载调试器。'))),

                    h('div', { className: 'f10-dbg-col' },
                      h('div', { className: 'f10-dbg-col-head' },
                        h('span', null, `局部变量与参数 (${(dbg.locals || []).length})`),
                        h('div', { className: 'f10-input-group', style: { flex: '0 1 280px' } },
                          h('input', {
                            type: 'text',
                            style: { minHeight: '23px', height: '23px', fontSize: '11.5px' },
                            placeholder: dbg.paused ? '表达式求值 (print)，如 user.getId()' : '断点暂停后可求值…',
                            disabled: !dbg.paused || debugBusy,
                            value: evalExprInput,
                            onChange: event => setEvalExprInput(event.target.value),
                            onKeyDown: event => {
                              if (event.key === 'Enter' && evalExprInput.trim()) {
                                void debugAct('eval', { expr: evalExprInput.trim() })
                              }
                            },
                          }),
                          h('button', {
                            type: 'button',
                            className: 'f10-btn f10-btn--sm f10-btn--primary',
                            style: { minHeight: '23px', padding: '1px 10px', whiteSpace: 'nowrap', flex: 'none' },
                            disabled: !dbg.paused || debugBusy || !evalExprInput.trim(),
                            onClick: () => { void debugAct('eval', { expr: evalExprInput.trim() }) },
                          }, '求值'))),
                      h('div', { className: 'f10-dbg-scroll' },
                        evalResult ? h('div', { className: 'f10-dbg-eval-res' }, `${evalResult.expr} = ${evalResult.result}`) : null,
                        dbg.localsWarning ? h('span', { style: { color: 'var(--f10-warn)' } }, dbg.localsWarning) : null,
                        (dbg.locals || []).length ? dbg.locals.map((item, idx) => {
                          const canExpand = isObjectRefValue(item.value)
                          const expState = expandedLocals[item.name]
                          return h('div', { key: idx, className: 'f10-dbg-kv', style: { flexDirection: 'column', gap: '2px' } },
                            canExpand
                              ? h('button', {
                                type: 'button',
                                className: 'f10-dbg-kv-btn',
                                onClick: () => { void toggleLocalExpand(item) },
                                title: expState?.open ? '收起字段' : '点击展开对象内部字段',
                              },
                              h('span', { className: 'f10-dbg-k' }, `${expState?.open ? '▾ ' : '▸ '}${item.name}`),
                              h('span', { className: 'f10-dbg-v' }, item.value))
                              : h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px', width: '100%' } },
                                h('span', { className: 'f10-dbg-k' }, item.name),
                                h('span', { className: 'f10-dbg-v' }, item.value)),
                            expState?.open ? h('div', { className: 'f10-dbg-kv-children' },
                              expState.loading ? h('span', { style: { color: 'var(--f10-faint)' } }, '正在读取字段…') : null,
                              expState.error ? h('span', { style: { color: 'var(--f10-warn)' } }, expState.error) : null,
                              (expState.fields || []).length
                                ? expState.fields.map((f, fi) => h('div', { key: fi, style: { display: 'flex', justifyContent: 'space-between', gap: '8px' } },
                                  h('span', { className: 'f10-dbg-k' }, f.name),
                                  h('span', { className: 'f10-dbg-v' }, f.value)))
                                : (!expState.loading && !expState.error ? h('span', { style: { color: 'var(--f10-faint)' } }, expState.value || '(无字段)') : null)) : null)
                        })
                          : (!dbg.localsWarning ? h('span', { style: { color: 'var(--f10-faint)' } }, dbg.paused ? '当前栈帧无局部变量。' : '暂停在断点时在此对照显示参数与局部变量。') : null))))
                    : (dbgBottomTab === 'breakpoints' ? h('div', { className: 'f10-dbg-scroll' },
                      bps.length ? bps.map(bp => h('div', {
                        key: bp.id,
                        style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
                      },
                      h('button', {
                        type: 'button',
                        className: 'f10-dbg-row-btn',
                        onClick: () => {
                          if (bp.relativePath) void openSourceFile(project, bp.moduleName || '', bp.relativePath, bp.line)
                          else void openSourceLocation(project, bp.className, '', bp.line)
                        },
                        title: `${bp.className}:${bp.line}`,
                      },
                      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                        `${bp.className}:${bp.line}`),
                      h('span', {
                        className: 'f10-badge ' + (bp.error ? 'f10-badge--warn' : bp.verified ? 'f10-badge--ok' : ''),
                        title: bp.error || '',
                      }, bp.error ? '失败' : bp.verified ? '已生效' : bp.deferred ? '待类加载' : '待连接')),
                      h('button', {
                        type: 'button',
                        className: 'f10-mini-btn f10-mini-btn--ghost',
                        title: '删除此断点',
                        onClick: () => { void debugAct('remove-breakpoint', { id: bp.id, className: bp.className, line: bp.line }) },
                      }, '×')))
                        : h('span', { style: { color: 'var(--f10-faint)' } }, '暂无断点，点击代码行号添加断点。'))
                      : h('div', { style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 } },
                        h('div', { className: 'f10-dbg-col-head' },
                          h('div', { style: { display: 'flex', gap: '6px' } },
                            h('button', {
                              type: 'button',
                              className: 'f10-mini-btn ' + (inspectorLogTab === 'console' ? 'f10-mini-btn--start' : 'f10-mini-btn--ghost'),
                              onClick: () => setInspectorLogTab('console'),
                            }, 'JDB 输出'),
                            h('button', {
                              type: 'button',
                              className: 'f10-mini-btn ' + (inspectorLogTab === 'dump' ? 'f10-mini-btn--start' : 'f10-mini-btn--ghost'),
                              onClick: () => setInspectorLogTab('dump'),
                            }, '线程快照')),
                          inspectorLogTab === 'console' && (dbg.consoleLines || []).length > 0 ? h('button', {
                            type: 'button', className: 'f10-mini-btn f10-mini-btn--ghost',
                            onClick: () => { void debugAct('clear-console') },
                          }, '清空') : null),
                        h('div', { className: 'f10-dbg-scroll f10-dbg-scroll--code' },
                          inspectorLogTab === 'dump'
                            ? (dbg.lastThreadDump ? `${dbg.lastThreadDump.capturedAt || ''} (PID ${dbg.lastThreadDump.pid || '?'})\n${dbg.lastThreadDump.output || ''}` : '点击上方「线程快照」抓包。')
                            : ((dbg.consoleLines || []).length ? dbg.consoleLines.join('\n') : '等待调试器输出…'))))) : null)))
        } else {
          mainContent = h('div', { className: 'f10-main' },
            showSidebar ? h('div', { className: 'f10-mobile-bar' },
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              onClick: () => setMobileListOpen(open => !open),
            }, mobileListOpen ? '收起项目列表' : `切换项目 (${assembledFolders.length} · ${activeAppCount} 运行中)`),
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              onClick: triggerRefresh,
            }, icon('refresh'), '刷新')) : null,

          h('header', { className: 'f10-head' },
            h('div', { className: 'f10-head-row' },
              h('div', { className: 'f10-head-info' },
                h('div', { className: 'f10-head-title' },
                  activeFolderObj ? h('button', {
                    type: 'button',
                    className: 'f10-btn f10-btn--sm',
                    title: '返回所属文件夹全局总览',
                    onClick: () => setViewMode('folder'),
                  }, icon('back'), activeFolderObj.name) : null,
                  h('span', { className: 'f10-badge ' + frameworkBadgeClass(project.framework) }, frameworkLabels[project.framework] || 'F10'),
                  h('h2', null, project.name || project.displayName),
                  project.subPath ? h('span', { className: 'f10-badge' }, project.subPath) : null,
                  h('span', { className: 'f10-status f10-tabular', role: 'status' },
                    h('span', { className: 'f10-dot', 'data-state': appStatus }),
                    (() => {
                      const label = states[appStatus] || appStatus
                      const elMs = getRunElapsedMs(runtime, nowMs)
                      const elStr = formatDurationLabel(elMs)
                      if (!elStr) return label
                      if (appStatus === 'starting' || appStatus === 'waiting-debugger' || appStatus === 'running') {
                        return `${label} · ${elStr}`
                      }
                      return label
                    })()),
                  headVisitUrl && appStatus !== 'running'
                    ? h('span', { style: { font: '11.5px Consolas,monospace', color: 'var(--f10-faint)' } }, headVisitUrl)
                    : null),
                h('div', { className: 'f10-path', title: project.directory }, project.directory)),
              h('div', { className: 'f10-head-actions' },
                appStatus === 'running' && headVisitUrl ? h('a', {
                  className: 'f10-btn f10-btn--success',
                  href: headVisitUrl,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  title: '在新标签页打开系统访问入口',
                }, icon('external'), '打开访问 ↗') : null,
                isFe && !appActive && (needFrontendInstall || frontendInstalling)
                  ? btn(frontendInstalling ? '安装中…' : `安装依赖 (${project.web?.packageManager || 'pnpm'})`, 'install', frontendInstalling, needFrontendInstall ? 'f10-btn--primary' : '', 'download', '安装前端依赖')
                  : null,
                !appActive ? btn('启动', 'start', frontendInstalling, needFrontendInstall ? '' : 'f10-btn--primary', 'play', isFe ? '启动前端开发服务' : (debugEnabledInput ? '启动后端（已勾选开启断点调试端口，不阻塞启动）' : '启动后端服务')) : null,
                !isFe ? h('button', {
                  type: 'button',
                  className: 'f10-btn' + (effectiveDebugSummary?.paused ? ' f10-btn--primary' : ''),
                  disabled: busy || pendingSelection || Boolean(runtime?.installing) || appStatus === 'stopping' || (!appActive && f9Building),
                  title: !appActive
                    ? '以调试模式启动并直接进入断点调试工作区（端口就绪后自动挂载）'
                    : (effectiveDebugSummary?.paused ? '当前已命中断点，点击查看代码与变量' : '进入断点调试工作区'),
                  onClick: () => {
                    manualDetachedRef.current.delete(project.directory)
                    if (!appActive) {
                      const dbgPref = resolveProjectDebugPref(project.directory, globalDefaultDebugPort)
                      const portVal = Number(debugPortInput) || dbgPref.preferredPort
                      const autoPort = !dbgPref.locked && (!String(debugPortInput || '').trim() || portVal === globalDefaultDebugPort)
                      setDebugEnabledInput(true)
                      saveProjectPref(project.directory, { debugEnabled: true })
                      setActiveTab('debug')
                      void act('start', { openLogs: false, debug: true, debugSuspend: false, debugPort: portVal, autoDebugPort: autoPort })
                    } else {
                      setActiveTab('debug')
                    }
                  },
                }, icon('debug'), effectiveDebugSummary?.paused ? '调试 · 已暂停' : effectiveDebugSummary?.connected ? '调试 · 已挂载' : '调试') : null,
                (() => {
                  const pairedFe = (!isFe && !isF9 && !appActive) ? findPairedFrontendForF10(project) : null
                  if (!pairedFe || pairedFe.runtime?.active) return null
                  return h('button', {
                    type: 'button',
                    className: 'f10-btn',
                    disabled: busy || pendingSelection || Boolean(pairedFe.runtime?.installing),
                    title: `使用当前配置并行启动 ${project.name} 与同组前端 ${pairedFe.name}`,
                    onClick: () => void startF10Pair(project, pairedFe, { useCurrentForm: true }),
                  }, icon('play'), '启动含前端')
                })(),
                !isFe && !isF9 && appActive && appStatus !== 'stopping'
                  ? btn(runtime?.compiling ? '编译中…' : '热编译', 'hot-compile', Boolean(runtime?.compiling), 'f10-btn--primary', 'bolt', '增量编译后端工程及已引入源码工程的 class，免重启生效')
                  : null,
                !isFe && !isF9 && appActive && appStatus !== 'stopping'
                  && project.hotload?.jarWatchEnabled && project.hotload?.jarWatchPath
                  && (project.hotload?.includedBuilds?.length > 0)
                  ? btn('热部署 JAR', 'hot-deploy-jar', Boolean(runtime?.compiling), '', 'bolt')
                  : null,
                isF9 && showHotCompile
                  ? btn(hotCompileLabel, 'hot-compile', hotCompileDisabled, 'f10-btn--primary', 'bolt',
                    jrebelNeedsRestart ? jrebelRestartHint : '增量编译 class 触发 JRebel 热加载')
                  : null,
                isF9 && appStatus !== 'stopping' && f9Modules.length > 0
                  ? btn(f9BuildMode === 'sync' ? '同步中…' : '同步模块', 'sync-modules', f9Building, '', 'refresh', '按依赖顺序将关联源码模块 install 到本地 Maven 仓库')
                  : null,
                appActive ? btn('重启', 'restart', appStatus === 'stopping', '', 'restart') : null,
                appActive ? btn('停止', 'stop', appStatus === 'stopping', 'f10-btn--danger', 'stop') : null,
                isF9 ? renderMavenMenu() : null,
                !showSidebar ? h('button', {
                  type: 'button',
                  className: 'f10-btn',
                  title: `${resourceSummaryTitle}，点击打开运行监控与端口排查`,
                  onClick: () => openMonitorModal(),
                }, '监控',
                conflictPorts.length > 0
                  ? h('span', { className: 'f10-badge f10-badge--warn' }, `${conflictPorts.length}冲突`)
                  : null) : null,
                !showSidebar ? h('button', {
                  type: 'button',
                  className: 'f10-btn',
                  title: '全局运行环境配置（默认先自动探测，探测不到可手动维护）',
                  onClick: () => openSettingsModal(''),
                }, icon('settings'), '环境',
                (envSummary?.relevantMissingCount > 0)
                  ? h('span', { className: 'f10-badge f10-badge--warn' }, String(envSummary.relevantMissingCount))
                  : null) : null,
                !sessionId ? h('button', {
                  type: 'button',
                  className: 'f10-btn',
                  disabled: busy || appActive || f9Building,
                  title: appActive ? '运行中不可移出，请先停止服务' : f9Building ? '正在执行构建，请稍候' : '从列表移出此应用（不删除本地文件）',
                  onClick: () => void removeApps(project.directory, project.name),
                }, icon('trash'), '移出此应用') : null)),

            h('div', { className: 'f10-subbar' },
              !isFe && (!isF9 || (project.profiles || []).length > 0) ? h('div', { className: 'f10-inline-field' },
                h('label', { htmlFor: 'f10-profile-select' }, isF9 ? 'Maven Profile' : '依赖配置'),
                h('select', {
                  id: 'f10-profile-select',
                  'aria-label': isF9 ? 'Maven Profile' : '打包依赖配置',
                  disabled: appActive || busy || pendingSelection || f9Building,
                  value: displayedProfile,
                  onChange: event => {
                    setProfile(event.target.value)
                    if (isF9) saveProjectPref(project.directory, { startupProfile: event.target.value })
                  },
                },
                h('option', { value: '' }, project.defaultProfile ? '默认 · ' + project.defaultProfile : '工程默认配置'),
                (project.profiles || []).map(value => h('option', { key: value, value }, value)))) : null,
              isF9 && f9Modules.length > 0 ? h('label', { className: 'f10-toggle', title: '启动前按依赖关系构建并安装关联源码模块' },
                h('input', {
                  type: 'checkbox',
                  checked: syncModulesInput,
                  disabled: appActive || busy || pendingSelection,
                  onChange: event => {
                    const checked = event.target.checked
                    setSyncModulesInput(checked)
                    saveF9Prefs(project.directory, { syncModules: checked })
                  },
                }), '启动前同步模块') : null,
              !isFe ? h('label', {
                className: 'f10-toggle',
                title: appActive
                  ? '已启动，如需切换调试端口开关请点击停止或重启'
                  : '启动时默认开放本地断点调试端口（若默认端口被其它服务占用将自动顺延空闲端口）',
              },
                h('input', {
                  type: 'checkbox',
                  checked: debugEnabledInput,
                  disabled: appActive || busy || pendingSelection,
                  onChange: event => {
                    const checked = event.target.checked
                    setDebugEnabledInput(checked)
                    saveProjectPref(project.directory, { debugEnabled: checked })
                  },
                }), `开启断点调试 (:${(appActive && runtime?.debug && runtime?.debugPort) ? runtime.debugPort : (debugPortInput || globalDefaultDebugPort)})`) : null,
              isF9 ? h('div', { className: 'f10-chips' },
                h('label', { className: 'f10-toggle', title: '启动或重启时应用此设置' },
                  h('input', {
                    type: 'checkbox',
                    checked: jrebelInput,
                    disabled: busy || pendingSelection || appStatus === 'stopping',
                    onChange: event => {
                      const checked = event.target.checked
                      setJrebelInput(checked)
                      saveF9Prefs(project.directory, { jrebel: checked })
                    },
                  }), 'JRebel 热加载'),
                jrebelLabel ? h('span', {
                  className: 'f10-badge ' + (jrebelReady ? 'f10-badge--ok' : jrebelNeedsRestart ? 'f10-badge--warn' : 'f10-badge--accent'),
                  title: jrebelReady && runtime.hotloadCount ? '本次启动以来的累计类重载次数' : undefined,
                }, jrebelLabel) : null,
                jrebelForRun && !jrebelInput
                  ? h('span', { className: 'f10-badge f10-badge--warn' }, 'JRebel · 重启后停用') : null) : null,
              h('div', { className: 'f10-chips' },
                isF9 && (project.startupHints?.length || readPrefs().projectPrefs?.[project.directory]?.f9Startup?.dependsOn?.length) ? h('button', {
                  className: 'f10-btn f10-btn--sm', type: 'button', 'aria-label': '查看启动顺序',
                  onClick: () => {
                    setActiveTab('config')
                    flowScroll.current?.scrollIntoView({ block: 'center' })
                  },
                }, icon('workflow'), '启动顺序') : null,
                h('span', { className: 'f10-chip' }, `端口 :${effectiveDetailPort ?? '?'}`),
                activeFePref?.mismatch
                  ? h('span', { className: 'f10-badge f10-badge--warn' }, `覆盖 :${activeFePref.savedPort}（工程识别 :${activeFePref.discoveredPort}）`)
                  : null,
                headVisitUrl ? h('span', { className: 'f10-chip' },
                  '入口 ', headVisitUrl,
                  activeCustomPath ? h('span', { className: 'f10-badge f10-badge--accent' }, '自定义') : null) : null,
                !isFe && project.dbSummary?.label ? h('span', { className: 'f10-chip' }, icon('db'), project.dbSummary.label) : null,
                !isFe && !isF9 && project.hotload?.classfileEnabled
                  ? h('span', { className: 'f10-badge ' + (runtime?.hotloadReady ? 'f10-badge--ok' : 'f10-badge--accent') },
                    runtime?.hotloadReady
                      ? ('热加载就绪' + (runtime?.hotloadCount ? ` (${runtime.hotloadCount})` : ''))
                      : '已启用热加载')
                  : null,
                !isFe && !isF9 && (project.hotload?.includedBuilds?.length > 0)
                  ? h('span', {
                    className: 'f10-chip',
                    title: project.hotload.includedBuilds.map(item => item.directory).join('\n'),
                  }, `含 ${project.hotload.includedBuilds.length} 个源码工程 (${project.hotload.includedBuilds.map(item => item.name).join(', ')})`)
                  : null,
                isF9 && f9SourceModules.length > 0
                  ? h('span', {
                    className: 'f10-chip',
                    title: f9SourceModules.map((item, idx) => `${idx + 1}. ${item.artifactId} (${item.directory})`).join('\n'),
                  }, `含 ${f9SourceModules.length} 个源码模块 (${f9SourceModules.map(item => item.name).join(', ')})`)
                  : null,
                jrebelModules.length > 0
                  ? h('span', {
                    className: 'f10-badge ' + (monitoredModules === jrebelModules.length ? 'f10-badge--ok' : 'f10-badge--warn'),
                    title: jrebelModules.map(module => `${module.name} · ${module.monitored ? '已监控' : '未确认监控'}`).join('\n'),
                  }, `源码模块已监控 ${monitoredModules}/${jrebelModules.length}`)
                  : null,
                isFe ? h('span', { className: 'f10-chip' }, icon('web'), `${project.web?.packageManager || 'pnpm'} · ${project.web?.bundler || 'vite'}`) : null,
                isFe && project.web?.backendServerUrl
                  ? h('span', { className: 'f10-chip' }, `代理 ${project.web.backendServerUrl}`) : null,
                needFrontendInstall && !appActive ? h('span', { className: 'f10-badge f10-badge--warn' }, '未安装依赖') : null,
                proxyBad ? h('span', { className: 'f10-badge f10-badge--warn' }, `同组后端端口为 :${matchedSibPort}`) : null,
                missingF10Gradle ? h('span', { className: 'f10-badge f10-badge--warn' }, '待配置 Gradle') : null,
                missingF9Toolchain ? h('span', { className: 'f10-badge f10-badge--warn' }, '待配置 JDK8 / Maven') : null,
                missingFeLauncher ? h('span', { className: 'f10-badge f10-badge--warn' }, `待配置 ${fePm}`) : null,
                runtime?.debugAddress ? h('button', {
                  type: 'button',
                  className: 'f10-badge ' + (effectiveDebugSummary?.paused ? 'f10-badge--warn' : effectiveDebugSummary?.connected ? 'f10-badge--ok' : 'f10-badge--accent'),
                  style: { cursor: 'pointer' },
                  title: '点击切换到「断点调试」页签',
                  onClick: () => setActiveTab('debug'),
                }, icon('debug'), effectiveDebugSummary?.paused ? `已暂停 :${runtime.debugPort}` : effectiveDebugSummary?.connected ? `已挂载 :${runtime.debugPort}` : `调试端口 :${runtime.debugPort}`) : null)),

            (!appActive && effectiveDetailPort && conflictByPort.has(effectiveDetailPort)) ? (() => {
              const conflict = conflictByPort.get(effectiveDetailPort)
              return h('div', { className: 'f10-notice', role: 'alert' },
                h('span', null, `⚠ 端口 :${effectiveDetailPort} 正被外部进程 ${conflict.conflictProcess} (PID ${conflict.conflictPid}) 占用，直接启动将会失败。`),
                h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm f10-btn--danger',
                  disabled: killPortBusy,
                  onClick: () => setPendingKillPort(conflict),
                }, '释放端口'))
            })() : null,

             activeTab === 'logs' && adviceFields.length ? h('div', { className: 'f10-notice' },
               h('span', null, memoryAdvice.reason === 'heap-oom'
                 ? '当前 Java 进程报告堆内存不足。'
                 : '启动时发生 ' + memoryAdvice.fullGcCount + ' 次'
                   + (memoryAdvice.reason === 'metaspace-gc' ? '类加载引起的全量回收' : '堆内存全量回收')
                   + '，累计暂停 ' + (memoryAdvice.pauseMs / 1000).toFixed(1) + ' 秒。'),
               enoughMemory ? h('button', {
                 type: 'button', className: 'f10-btn f10-btn--sm',
                 title: adviceFields.map(field => field.label + ' ' + memoryAdvice.options[field.key]).join('，'),
                 disabled: busy || pendingSelection,
                 onClick: () => fillJvmMemoryAdvice(adviceFields, memoryAdvice.options),
               }, '填入建议值') : memoryAvailable ? h('span', null,
                 '本机当前可用 ' + (formatMemGb(systemMetrics.memFreeBytes) || '0 GB') + '，这组配置建议至少保留 '
                   + formatMemGb(memoryAdvice.minFreeMb * (1024 ** 2)) + ' 可用内存。') : null) : null,

            (runtime?.stages?.length > 0 || typeof runtime?.lastTiming?.lastDurationMs === 'number') ? (() => {
              const hasCurrentStages = runtime.stages?.length > 0
              const stages = hasCurrentStages
                ? runtime.stages
                : (runtime.lastTiming?.lastStages || []).map(stage => ({ ...stage, status: 'ok' }))
              const totalMs = hasCurrentStages ? getRunElapsedMs(runtime, nowMs) : null
              const prevMs = hasCurrentStages ? runtime.previousTiming?.lastDurationMs : runtime.lastTiming?.lastDurationMs
              const bestMs = (hasCurrentStages ? runtime.previousTiming?.bestDurationMs : null) ?? runtime.lastTiming?.bestDurationMs
              const slowWarn = (appStatus === 'starting' || appStatus === 'waiting-debugger')
                && typeof prevMs === 'number' && typeof totalMs === 'number' && totalMs > prevMs
              const diffMs = (appStatus === 'running' && typeof totalMs === 'number' && typeof prevMs === 'number')
                ? totalMs - prevMs
                : null
              const diffLabel = (diffMs !== null && Math.abs(diffMs) >= 1000)
                ? (diffMs < 0 ? `（快 ${formatDurationLabel(-diffMs)}）` : `（慢 ${formatDurationLabel(diffMs)}）`)
                : ''
              return h('section', { className: 'f10-pipe', 'aria-label': '启动阶段耗时时间轴' },
                h('div', { className: 'f10-pipe-head' },
                  h('span', { style: { fontWeight: 700, color: appStatus === 'running' ? 'var(--f10-ok)' : appStatus === 'failed' ? 'var(--f10-bad)' : 'var(--f10-ink)' } },
                    hasCurrentStages
                      ? (appStatus === 'running' ? '服务启动成功' : appStatus === 'failed' ? '启动失败' : '启动阶段耗时')
                      : '启动阶段耗时'),
                  h('div', { className: 'f10-tabular', style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', font: '600 11.5px Consolas,"Microsoft YaHei",monospace' } },
                    totalMs !== null ? h('span', {
                      style: {
                        color: slowWarn ? 'var(--f10-warn)' : appStatus === 'running' ? 'var(--f10-ok)' : appStatus === 'failed' ? 'var(--f10-bad)' : 'var(--f10-accent)',
                      },
                    }, `${appStatus === 'running' ? '启动耗时' : '已用时'} ${formatDurationLabel(totalMs)}`) : null,
                    typeof prevMs === 'number' ? h('span', {
                      style: { color: 'var(--f10-faint)', fontWeight: 500 },
                      title: typeof bestMs === 'number' ? `历史最快 ${formatDurationLabel(bestMs)}` : undefined,
                    }, `${hasCurrentStages ? (appStatus === 'running' ? '上次' : '上次参考') : '上次启动'} ${formatDurationLabel(prevMs)}${diffLabel}`) : null)),
                stages.length ? h('div', { className: 'f10-pipe-steps' },
                  stages.map((st, idx) => {
                    const stMs = getStageDurationMs(st, nowMs)
                    const stText = (stMs !== null && (stMs > 0 || st.status === 'running')) ? formatDurationLabel(stMs) : ''
                    return h(React.Fragment, { key: st.id || idx },
                      idx > 0 ? h('span', { style: { color: 'var(--f10-faint)' }, 'aria-hidden': true }, '→') : null,
                      h('span', { className: 'f10-pipe-step', 'data-state': st.status },
                        h('span', {
                          className: 'f10-dot',
                          'data-state': st.status === 'running' ? 'starting' : st.status === 'ok' ? 'running' : st.status === 'failed' ? 'failed' : 'idle',
                        }),
                        h('span', null, st.label),
                        stText ? h('span', {
                          className: 'f10-tabular',
                          style: {
                            fontFamily: 'Consolas,monospace',
                            color: st.status === 'running' ? 'var(--f10-accent)' : 'var(--f10-faint)',
                          },
                        }, stText) : null))
                  })) : null,
                stages.some(s => Array.isArray(s.subSteps) && s.subSteps.length > 0)
                  ? h('div', { className: 'f10-pipe-subs' },
                    stages
                      .filter(s => Array.isArray(s.subSteps) && s.subSteps.length > 0)
                      .flatMap(s => s.subSteps)
                      .map(sub => {
                        const subMs = getStageDurationMs(sub, nowMs)
                        const subText = (subMs !== null && (subMs > 0 || sub.status === 'running')) ? formatDurationLabel(subMs) : ''
                        return h('span', { key: sub.id, className: 'f10-pipe-sub' },
                          h('span', {
                            className: 'f10-dot',
                            'data-state': sub.status === 'running' ? 'starting' : sub.status === 'ok' ? 'running' : sub.status === 'failed' ? 'failed' : 'idle',
                          }),
                          h('span', null, sub.label),
                          subText ? h('span', { className: 'f10-tabular', style: { fontFamily: 'Consolas,monospace' } }, subText) : null)
                      }))
                  : null)
            })() : null,

            runtime?.compileState ? h('div', {
              className: 'f10-notice ' + (
                runtime.compileState.status === 'failed' ? 'f10-notice--error'
                  : runtime.compileState.status === 'ok' ? 'f10-notice--ok' : ''
              ),
            },
            h('span', { title: runtime.compileState.reloadedClasses?.join('\n') }, runtime.compileState.message),
            !isFe && !isF9 && appActive && !project.hotload?.classfileEnabled && runtime.compileState.status === 'ok'
              ? h('span', { style: { color: 'var(--f10-warn)', fontSize: '11.5px' } },
                '提示：项目未开启 hotload.dev.classfile.enabled=1，热加载不会自动生效，可在项目配置中开启后重启。') : null) : null,
            runtime?.installState ? h('div', {
              className: 'f10-notice ' + (
                runtime.installState.status === 'failed' ? 'f10-notice--error'
                  : runtime.installState.status === 'ok' ? 'f10-notice--ok' : ''
              ),
            },
            h('span', null, runtime.installState.message),
            runtime.installState.status === 'ok' && !appActive
              ? btn('启动', 'start', false, 'f10-btn--sm f10-btn--primary', 'play') : null) : null,
            runtime?.debugAddress && appStatus === 'waiting-debugger' ? h('div', { className: 'f10-notice' },
              h('span', null, '调试端口正等待调试器连接 ' + runtime.debugAddress),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm f10-btn--primary',
                onClick: () => { setActiveTab('debug'); void debugAct('attach') },
              }, icon('debug'), '立即连接内置调试器')) : null,
            effectiveDebugSummary?.paused ? h('div', { className: 'f10-notice f10-notice--ok' },
              h('span', null, `断点已暂停：${effectiveDebugSummary.location?.className || ''}${effectiveDebugSummary.location?.method ? '.' + effectiveDebugSummary.location.method : ''}（第 ${effectiveDebugSummary.location?.line ?? '?'} 行）`),
              activeTab !== 'debug' ? h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm f10-btn--primary',
                onClick: () => setActiveTab('debug'),
              }, icon('debug'), '查看变量与单步') : null) : null,
            !isFe && !isF9 && !project.hasBootRunJvmArgs && !appActive ? h('div', { className: 'f10-notice' },
              '工程脚本未识别到 bootRun 的 JVM 参数，请核对 F10 模板配置。') : null,
            missingF10Gradle && !appActive ? h('div', { className: 'f10-notice' },
              h('span', null, '未自动探测到 F10 Gradle 启动脚本（如 gradle21.cmd 或 gradle.bat），请手动维护后启动。'),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm f10-btn--primary',
                onClick: () => openSettingsModal('f10.gradleLauncher'),
              }, icon('settings'), '去配置运行环境 →')) : null,
            !missingF10Gradle && missingF10Java && !appActive ? h('div', { className: 'f10-notice' },
              h('span', null, '未探测到 F10 配套 JDK 21 目录（仅影响内置 jdb 断点调试与线程快照；启动不注入 JAVA_HOME）。'),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                onClick: () => openSettingsModal('f10.javaHome'),
              }, icon('settings'), '补充 JDK 21')) : null,
            missingF9Toolchain && !appActive ? h('div', { className: 'f10-notice' },
              h('span', null, '未自动检测到完整的 JDK 8 或 Maven 路径，请在全局环境配置或「项目配置」填写后再启动。'),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm f10-btn--primary',
                onClick: () => openSettingsModal('f9.javaHome'),
              }, icon('settings'), '去配置运行环境 →')) : null,
            missingFeLauncher && !appActive ? h('div', { className: 'f10-notice' },
              h('span', null, `未在系统 PATH 中探测到前端命令 ${fePm}.cmd，请维护可执行路径。`),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm f10-btn--primary',
                onClick: () => openSettingsModal('frontend.' + fePm + 'Bin'),
              }, icon('settings'), '去配置运行环境 →')) : null,
            proxyBad ? h('div', { className: 'f10-notice' },
              h('span', null, `代理提示：当前前端代理指向 ${project.web.backendServerUrl}，同组后端端口为 :${matchedSibPort}，可在「项目配置」一键对齐。`)) : null,
            isFe && activeFePref?.mismatch ? h('div', { className: 'f10-notice', role: 'status' },
              h('span', null, `前端端口差异提示：当前保留本地覆盖端口 :${activeFePref.savedPort}，与工程识别端口 :${activeFePref.discoveredPort} 不一致（将按 :${activeFePref.savedPort} 启动）。`),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm f10-btn--primary',
                disabled: busy || pendingSelection,
                onClick: () => resetFrontendPortOverride(project),
              }, `切回工程端口 :${activeFePref.discoveredPort}`)) : null,
            isFe && project.portDiagnostic && !activeFePref?.locked ? h('div', { className: 'f10-notice f10-notice--error', role: 'alert' },
              h('span', null, project.portDiagnostic)) : null,
            isF9 && runtime?.startupMessage ? h('div', { className: 'f10-notice f10-notice--info', role: 'status' },
              h('span', null, runtime.startupMessage)) : null,
            (actionError || connectionError)
              ? h('div', { role: 'alert', className: 'f10-notice f10-notice--error' },
                h('span', null, actionError || connectionError)) : null,
            runtime?.error
              ? h('div', { role: 'alert', className: 'f10-notice f10-notice--error' },
                h('span', null, '运行错误：' + runtime.error + (needFrontendInstall ? '（检测到缺少前端依赖）' : '')),
                h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                  needFrontendInstall && !appActive
                    ? btn(frontendInstalling ? '安装中…' : '安装依赖', 'install', frontendInstalling, 'f10-btn--sm f10-btn--primary', 'download') : null,
                  activeTab !== 'logs' ? h('button', {
                    type: 'button', className: 'f10-btn f10-btn--sm',
                    onClick: () => setActiveTab('logs'),
                  }, '查看日志') : null)) : null),

          h('div', { className: 'f10-tabs' },
            h('div', { className: 'f10-tab-list', role: 'tablist', 'aria-label': '工作台视图' },
              h('button', {
                type: 'button', role: 'tab', className: 'f10-tab',
                'aria-selected': activeTab === 'logs' ? 'true' : 'false',
                onClick: () => setActiveTab('logs'),
              }, h('span', { className: 'f10-dot', 'data-state': appStatus }), '运行日志'),
              !isFe ? h('button', {
                type: 'button', role: 'tab', className: 'f10-tab',
                'aria-selected': activeTab === 'debug' ? 'true' : 'false',
                onClick: () => setActiveTab('debug'),
              },
              icon('debug'),
              '断点调试',
              effectiveDebugSummary?.paused
                ? h('span', { className: 'f10-badge f10-badge--warn' }, '已暂停')
                : effectiveDebugSummary?.connected
                  ? h('span', { className: 'f10-badge f10-badge--ok' }, '已挂载')
                  : (effectiveDebugSummary?.breakpointCount > 0
                    ? h('span', { className: 'f10-badge' }, String(effectiveDebugSummary.breakpointCount))
                    : null)) : null,
              h('button', {
                type: 'button', role: 'tab', className: 'f10-tab',
                'aria-selected': activeTab === 'config' ? 'true' : 'false',
                onClick: () => setActiveTab('config'),
              }, '项目配置', configDirty || jvmMemoryDirty || startupEdits ? h('span', { className: 'f10-dirty-dot', title: '有未保存的修改' }) : null),
              h('button', {
                type: 'button', role: 'tab', className: 'f10-tab',
                'aria-selected': activeTab === 'raw' ? 'true' : 'false',
                onClick: () => setActiveTab('raw'),
              }, '配置文件', rawDirty ? h('span', { className: 'f10-dirty-dot', title: '有未保存的修改' }) : null)),
            showSidebar ? h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              title: sidebarCollapsed ? '展开左侧工程列表栏' : '收起左侧工程列表栏，给代码/日志更多空间',
              onClick: () => setSidebarCollapsed(c => !c),
            }, icon('panelLeft'), sidebarCollapsed ? '展开工程栏' : '收起工程栏') : null),

          activeTab === 'logs' ? h('div', { className: 'f10-body' },
            h('div', { className: 'f10-log-tools' },
              !isFe ? h('div', { className: 'f10-pills', role: 'group', 'aria-label': '日志分类' },
                LOG_VIEWS.map(([key, label]) => h('button', {
                  key, type: 'button', className: 'f10-pill', 'aria-pressed': logView === key ? 'true' : 'false',
                  onClick: () => { setLogView(key); writePrefs({ logView: key }) },
                }, label))) : null,
              h('div', { className: 'f10-search f10-log-search' },
                icon('search'),
                h('input', {
                  type: 'search', 'aria-label': '搜索日志', placeholder: '搜索运行日志…',
                  value: search, onChange: event => setSearch(event.target.value),
                })),
              currentLogView !== 'gc' ? h('label', { className: 'f10-toggle' },
                h('input', { type: 'checkbox', checked: errorsOnly, onChange: event => setErrorsOnly(event.target.checked) }), '只看错误') : null,
              h('label', { className: 'f10-toggle' },
                h('input', { type: 'checkbox', checked: follow, onChange: event => setFollow(event.target.checked) }), '跟随滚动'),
              h('button', {
                type: 'button', className: 'f10-btn f10-btn--sm', disabled: !logs.length || busy, title: '清空当前应用的全部日志，含筛选隐藏的内容',
                onClick: () => { void act('clear-logs', { target: isFe ? 'frontend' : 'backend' }) },
              }, icon('trash'), '清空'),
              h('button', {
                type: 'button', className: 'f10-btn f10-btn--sm', disabled: !visibleLogs.length,
                onClick: async () => {
                  try { await navigator.clipboard.writeText(visibleLogs.join('\n')) }
                  catch { setActionError('无法写入剪贴板，可以选中日志手动复制。') }
                },
              }, icon('copy'), '复制'),
              h('span', { className: 'f10-count' }, `${visibleLogs.length} / ${logs.length} 行`)),
            h('div', { className: 'f10-console', ref: consoleRef, role: 'region', 'aria-label': '运行日志', tabIndex: 0 },
              visibleLogs.length ? visibleLogs.map((line, index) => h('div', {
                key: index,
                className: 'f10-log-line ' + (isError(line) ? 'f10-log-error' : /\bWARN(?:ING)?\b/.test(line) ? 'f10-log-warn'
                  : /^\[(?:F10|F9|前端)(?:\s[^\]]+)?\]/.test(line) ? 'f10-log-accent' : ''),
              }, line)) : h('span', { className: 'f10-empty' }, logs.length ? '没有匹配的日志。' : '启动后，实时控制台输出会显示在这里。'))) : null,

          activeTab === 'config' ? h('div', { className: 'f10-body f10-body--scroll' },
            h('div', { className: 'f10-cfg-bar' },
              h('span', { style: { fontSize: '12px', color: 'var(--f10-faint)' } },
                configLoading ? '正在读取配置文件…' : (configDirty || jvmMemoryDirty || startupEdits ? '有未保存的配置修改' : '工程配置写回源文件，启动依赖与访问入口仅保存在本机。')),
              h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                h('button', {
                  type: 'button', className: 'f10-btn f10-btn--sm', disabled: configLoading || configSaving,
                  onClick: () => { void loadStructuredConfig(project, true) },
                }, icon('refresh'), '重新加载'),
                h('button', {
                  type: 'button', className: 'f10-btn f10-btn--sm f10-btn--primary',
                  disabled: configLoading || configSaving || !configDraft || configProject !== project.directory,
                  onClick: () => { void saveConfig() },
                }, icon('save'), configSaving ? '保存中…' : '保存配置'))),

            configNotice ? h('div', {
              className: 'f10-notice ' + (configNotice.type === 'error' ? 'f10-notice--error' : 'f10-notice--ok'),
              role: configNotice.type === 'error' ? 'alert' : 'status',
            },
            h('span', null, configNotice.text),
            configNotice.type === 'ok' && appActive && !configNotice.local
              ? btn('重启生效', 'restart', appStatus === 'stopping', 'f10-btn--sm', 'restart') : null) : null,

            configDraft && configProject === project.directory ? (() => {
              const cfgIsFe = configDraft.framework === 'frontend'
              const cfgIsF9 = configDraft.framework === 'f9'
              const cards = [
                h('section', { key: 'visit', className: 'f10-cfg-card' },
                  h('div', { className: 'f10-cfg-card-head' },
                    h('span', { className: 'f10-cfg-title' }, icon('external'), '访问入口设置（打开访问 ↗）'),
                    h('span', { className: 'f10-cfg-sub' }, `自动识别：${project.url || '未知'}`)),
                  h('div', { className: 'f10-form-grid' },
                    field('自定义访问路径（留空走自动默认）', h('input', {
                      type: 'text',
                      value: customVisitInput,
                      placeholder: '如 /epoint-web/frame/login 或 http://localhost:8080/...',
                      onChange: event => { setCustomVisitInput(event.target.value); setConfigDirty(true) },
                    })),
                    field('最终跳转地址预览', h('div', { className: 'f10-chip', style: { minHeight: '29px' } }, effectiveUrl || '请先完善端口与上下文路径')))),
              ]

              if (cfgIsF9) cards.unshift(startupCard())
              if (cfgIsFe) {
                const feCfg = configDraft.frontend || {}
                cards.push(h('section', { key: 'fe', className: 'f10-cfg-card' },
                  h('div', { className: 'f10-cfg-card-head' },
                    h('span', { className: 'f10-cfg-title' }, icon('web'), `前端开发服务（${feCfg.packageManager || 'pnpm'} · ${feCfg.bundler || 'vite'}）`),
                    h('button', {
                      type: 'button',
                      className: 'f10-btn f10-btn--sm',
                      disabled: frontendInstalling || appActive,
                      onClick: () => { void act('install', { openLogs: true }) },
                    }, icon('download'), frontendInstalling ? '安装中…' : '重新安装依赖')),
                  h('div', { className: 'f10-form-grid' },
                    field('前端开发端口（本面板偏好）', h('div', { className: 'f10-input-group' },
                      h('input', {
                        type: 'number', min: 1, max: 65535, value: frontendPortInput,
                        placeholder: activeFePref?.discoveredPort ? `跟随工程识别 :${activeFePref.discoveredPort}` : '如 5173',
                        onChange: event => { setFrontendPortInput(event.target.value); setConfigDirty(true) },
                      }),
                      activeFePref?.mismatch ? h('button', {
                        type: 'button',
                        className: 'f10-btn f10-btn--sm',
                        onClick: () => resetFrontendPortOverride(project),
                      }, `切回 :${activeFePref.discoveredPort}`) : null)),
                    activeFePref?.mismatch ? h('span', { className: 'f10-cfg-sub f10-field--full', style: { color: 'var(--f10-warn)' } },
                      `本地覆盖端口 :${activeFePref.savedPort} 与工程识别端口 :${activeFePref.discoveredPort} 不一致；留空或点击「切回」即可跟随工程配置。`)
                      : (activeFePref?.discoveredPort ? h('span', { className: 'f10-cfg-sub f10-field--full' },
                        `当前工程识别端口 :${activeFePref.discoveredPort}（未修改时不写入本地覆盖偏好）`) : null),
                    field('启动脚本 / 构建器', h('div', { className: 'f10-chip', style: { minHeight: '29px' } },
                      `${feCfg.packageManager || 'pnpm'} run ${feCfg.devScript || 'dev'} (${feCfg.bundler || 'vite'})`)),
                    field('后端代理地址 (BACKEND_SERVER_URL)', h('div', { className: 'f10-input-group' },
                      h('input', {
                        type: 'text',
                        value: feCfg.backendServerUrl || '',
                        disabled: !feCfg.hasBackendUrlVar,
                        placeholder: feCfg.hasBackendUrlVar ? 'http://localhost:8380' : '未在 vite.config 中定义 BACKEND_SERVER_URL',
                        onChange: event => updateDraft('frontend', 'backendServerUrl', event.target.value),
                      }),
                      feCfg.hasBackendUrlVar && siblingBackend?.port ? h('button', {
                        type: 'button',
                        className: 'f10-btn f10-btn--sm',
                        onClick: () => updateDraft('frontend', 'backendServerUrl', 'http://localhost:' + siblingBackend.port),
                      }, `对齐 :${siblingBackend.port}`) : null), true),
                    field('依赖安装根目录', h('div', { className: 'f10-chip', style: { minHeight: '29px' } },
                      feCfg.installDirectory || project.directory), true))))
                return cards
              }

              const sibFeForBackend = findSiblingFrontendWithVar(project)
              const proxyPreviewUrl = project.frontend?.backendServerUrl || sibFeForBackend?.web?.backendServerUrl || '未设置'
              cards.push(
                h('section', { key: 'jdbc', className: 'f10-cfg-card' },
                  h('div', { className: 'f10-cfg-card-head' },
                    h('span', { className: 'f10-cfg-title' }, icon('db'), '数据库配置（JDBC）'),
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                      h('span', { className: 'f10-cfg-sub' }, 'src/main/resources/jdbc.properties'),
                      h('button', {
                        type: 'button', className: 'f10-btn f10-btn--sm', disabled: Boolean(dbCheckState?.checking),
                        onClick: () => { void testDb() },
                      }, dbCheckState?.checking ? '探测中…' : '测试连通性'))),
                  dbCheckState && !dbCheckState.checking ? h('div', {
                    className: 'f10-notice ' + (dbCheckState.ok ? 'f10-notice--ok' : 'f10-notice--error'),
                  }, dbCheckState.message + (dbCheckState.latencyMs != null ? `（耗时 ${dbCheckState.latencyMs}ms）` : '')) : null,
                  h('div', { className: 'f10-form-grid' },
                    field('JDBC URL (url)', h('input', {
                      type: 'text', value: configDraft.jdbc.url,
                      placeholder: 'jdbc:mysql://127.0.0.1:3306/f10?...',
                      onChange: event => updateDraft('jdbc', 'url', event.target.value),
                    }), true),
                    field('用户名 (username)', h('input', {
                      type: 'text', value: configDraft.jdbc.username,
                      onChange: event => updateDraft('jdbc', 'username', event.target.value),
                    })),
                    field('密码 (password)', h('div', { className: 'f10-input-group' },
                      h('input', {
                        type: showPassword ? 'text' : 'password',
                        value: configDraft.jdbc.password,
                        onChange: event => updateDraft('jdbc', 'password', event.target.value),
                      }),
                      h('button', {
                        type: 'button', className: 'f10-btn f10-btn--sm',
                        onClick: () => setShowPassword(value => !value),
                      }, icon('eye'), showPassword ? '隐藏' : '显示'))),
                    field('初始连接 (initialSize)', h('input', {
                      type: 'number', min: 0, value: configDraft.jdbc.initialSize,
                      onChange: event => updateDraft('jdbc', 'initialSize', event.target.value),
                    })),
                    field('最小空闲 (minIdle)', h('input', {
                      type: 'number', min: 0, value: configDraft.jdbc.minIdle,
                      onChange: event => updateDraft('jdbc', 'minIdle', event.target.value),
                    })),
                    field('最大连接 (maxActive)', h('input', {
                      type: 'number', min: 0, value: configDraft.jdbc.maxActive,
                      onChange: event => updateDraft('jdbc', 'maxActive', event.target.value),
                    })))),

                cfgIsF9 ? h('section', { key: 'app', className: 'f10-cfg-card' },
                  h('div', { className: 'f10-cfg-card-head' },
                    h('span', { className: 'f10-cfg-title' }, 'Tomcat 容器与应用配置'),
                    h('span', { className: 'f10-cfg-sub' },
                      configDraft.maven?.hasApplicationProps ? 'pom.xml / application.properties' : 'pom.xml (tomcat7-maven-plugin)')),
                  h('div', { className: 'f10-form-grid' },
                    field('Tomcat 端口 (' + (configDraft.maven?.tomcatPortSource === 'plugin' ? 'plugin <port>' : 'maven.tomcat.port') + ')', h('input', {
                      type: 'number', min: 1, max: 65535, value: configDraft.application.port,
                      onChange: event => updateDraft('application', 'port', event.target.value),
                    })),
                    field('访问路径 (' + (configDraft.maven?.tomcatPathSource === 'plugin' ? 'plugin <path>' : 'maven.tomcat.path') + ')', h('input', {
                      type: 'text', value: configDraft.application.contextPath, placeholder: '/epoint-web',
                      onChange: event => updateDraft('application', 'contextPath', event.target.value),
                    })),
                    configDraft.maven?.hasApplicationProps ? field('应用名称 (application.name)', h('input', {
                      type: 'text', value: configDraft.application.name ?? '',
                      onChange: event => updateDraft('application', 'name', event.target.value),
                    })) : null,
                    configDraft.maven?.hasApplicationProps ? field('扩展扫描包 (spring.component-scan.base-packages)', h('input', {
                      type: 'text', value: configDraft.application.scanPackages ?? '', placeholder: 'com.test,com.test2',
                      onChange: event => updateDraft('application', 'scanPackages', event.target.value),
                    })) : null),
                  (configDraft.frontend || sibFeForBackend) ? h('label', { className: 'f10-toggle', style: { marginTop: '2px', color: 'var(--f10-ink)' } },
                    h('input', {
                      type: 'checkbox', checked: syncFrontendProxy,
                      onChange: event => setSyncFrontendProxy(event.target.checked),
                    }),
                    `保存时同步更新同组前端 vite.config 的 BACKEND_SERVER_URL（当前：${proxyPreviewUrl}）`) : null)
                  : h('section', { key: 'app', className: 'f10-cfg-card' },
                    h('div', { className: 'f10-cfg-card-head' },
                      h('span', { className: 'f10-cfg-title' }, '应用与服务代理'),
                      h('span', { className: 'f10-cfg-sub' }, 'src/main/resources/application.properties')),
                    h('div', { className: 'f10-form-grid' },
                      field('服务端口 (server.port)', h('input', {
                        type: 'number', min: 1, max: 65535, value: configDraft.application.port,
                        onChange: event => updateDraft('application', 'port', event.target.value),
                      })),
                      field('访问路径 (context-path)', h('input', {
                        type: 'text', value: configDraft.application.contextPath, placeholder: '/epoint-web',
                        onChange: event => updateDraft('application', 'contextPath', event.target.value),
                      })),
                      field('应用名称 (spring.application.name)', h('input', {
                        type: 'text', value: configDraft.application.name,
                        onChange: event => updateDraft('application', 'name', event.target.value),
                      })),
                      field('Nacos 注册开关', h('select', {
                        value: configDraft.application.nacosEnabled,
                        onChange: event => updateDraft('application', 'nacosEnabled', event.target.value),
                      },
                      h('option', { value: 'false' }, 'false（普通模式）'),
                      h('option', { value: 'true' }, 'true（微服务模式）'),
                      h('option', { value: '' }, '留空'))),
                      field('Nacos 地址 (nacos.config.server)', h('input', {
                        type: 'text', value: configDraft.application.nacosServer, placeholder: '127.0.0.1:8848',
                        onChange: event => updateDraft('application', 'nacosServer', event.target.value),
                      })),
                      field('Nacos 命名空间', h('input', {
                        type: 'text', value: configDraft.application.nacosNamespace,
                        onChange: event => updateDraft('application', 'nacosNamespace', event.target.value),
                      }))),
                    (configDraft.frontend || sibFeForBackend) ? h('label', { className: 'f10-toggle', style: { marginTop: '2px', color: 'var(--f10-ink)' } },
                      h('input', {
                        type: 'checkbox', checked: syncFrontendProxy,
                        onChange: event => setSyncFrontendProxy(event.target.checked),
                      }),
                      `保存时同步更新同组前端 vite.config 的 BACKEND_SERVER_URL（当前：${proxyPreviewUrl}）`) : null),

                h('section', { key: 'frame', className: 'f10-cfg-card' },
                  h('div', { className: 'f10-cfg-card-head' },
                    h('span', { className: 'f10-cfg-title' }, '框架常用参数'),
                    h('span', { className: 'f10-cfg-sub' }, 'src/main/resources/epointframe.properties')),
                  h('div', { className: 'f10-form-grid' },
                    field('Redis 地址 (redisSetting)', h('input', {
                      type: 'text', value: configDraft.frame.redisSetting, placeholder: 'redis://127.0.0.1:6379',
                      onChange: event => updateDraft('frame', 'redisSetting', event.target.value),
                    })),
                    field('启动初始化屏蔽 (epointStartInit)', h('input', {
                      type: 'text', value: configDraft.frame.epointStartInit, placeholder: 'nocache;notask',
                      onChange: event => updateDraft('frame', 'epointStartInit', event.target.value),
                    })),
                    field('工作流缓存 (Workflow_Cache_Enable)', h('select', {
                      value: configDraft.frame.workflowCacheEnable,
                      onChange: event => updateDraft('frame', 'workflowCacheEnable', event.target.value),
                    },
                    h('option', { value: '0' }, '0（不缓存，开发推荐）'),
                    h('option', { value: '1' }, '1（开启缓存）'),
                    h('option', { value: '' }, '未设置'))),
                    !cfgIsF9 ? field('ClassFile 热加载', h('select', {
                      value: configDraft.frame.hotloadDevClassfile,
                      onChange: event => updateDraft('frame', 'hotloadDevClassfile', event.target.value),
                    },
                    h('option', { value: '1' }, '1（启用）'),
                    h('option', { value: '0' }, '0（禁用）'),
                    h('option', { value: '' }, '未设置'))) : null,
                    !cfgIsF9 ? field('JAR 自动监听 (jarhotload.watch.enabled)', h('select', {
                      value: configDraft.frame.jarHotloadEnabled ?? '',
                      onChange: event => updateDraft('frame', 'jarHotloadEnabled', event.target.value),
                    },
                    h('option', { value: '1' }, '1（启用）'),
                    h('option', { value: '0' }, '0（禁用）'),
                    h('option', { value: '' }, '未设置'))) : null,
                    !cfgIsF9 ? field('JAR 监听目录 (jarhotload.watch.path)', h('input', {
                      type: 'text', value: configDraft.frame.jarHotloadWatchPath ?? '', placeholder: '填写用于热部署的 JAR 目录',
                      onChange: event => updateDraft('frame', 'jarHotloadWatchPath', event.target.value),
                    })) : null,
                    field('SOA 服务端开关 (enableSoaFlag)', h('select', {
                      value: configDraft.frame.enableSoaFlag,
                      onChange: event => updateDraft('frame', 'enableSoaFlag', event.target.value),
                    },
                    h('option', { value: '1' }, '1（启用）'),
                    h('option', { value: '0' }, '0（关闭）'),
                    h('option', { value: '' }, '未设置'))),
                    field('SOA 地址 (SOAAddress)', h('input', {
                      type: 'text', value: configDraft.frame.soaAddress,
                      onChange: event => updateDraft('frame', 'soaAddress', event.target.value),
                    })))),

                cfgIsF9 ? h('section', { key: 'maven', className: 'f10-cfg-card' },
                  h('div', { className: 'f10-cfg-card-head' },
                    h('span', { className: 'f10-cfg-title' }, 'Maven / JDK 8 工具链与运行配置（单项目覆写）'),
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                      h('span', { className: 'f10-cfg-sub' }, '留空走全局环境配置或 .devflow/local.json'),
                      h('button', {
                        type: 'button', className: 'f10-btn f10-btn--sm',
                        onClick: () => openSettingsModal('f9.javaHome'),
                      }, icon('settings'), '全局环境配置'))),
                  h('div', { className: 'f10-form-grid' },
                    field('JDK 8 目录 (JAVA_HOME)', h('input', {
                      type: 'text',
                      value: javaHomeInput,
                      placeholder: configDraft.maven?.toolchain?.javaHome || '留空使用全局配置或自动探测',
                      onChange: event => { setJavaHomeInput(event.target.value); setConfigDirty(true) },
                    }), true),
                    field('Maven 可执行文件 (mvn.bat)', h('input', {
                      type: 'text',
                      value: mavenBinInput,
                      placeholder: configDraft.maven?.toolchain?.mavenBin || '留空使用全局配置或自动探测',
                      onChange: event => { setMavenBinInput(event.target.value); setConfigDirty(true) },
                    }), true),
                    field('Maven settings.xml（可选）', h('input', {
                      type: 'text',
                      value: mavenSettingsInput,
                      placeholder: '留空使用 Maven 默认配置',
                      onChange: event => { setMavenSettingsInput(event.target.value); setConfigDirty(true) },
                    }), true),
                    field('同步方式', h('select', {
                      id: 'f10-module-sync-mode',
                      value: moduleSyncModeInput,
                      disabled: configSaving,
                      title: '适用于有共同 Maven 聚合根的多模块启动前同步、手动同步与清理重建',
                      onChange: event => { setModuleSyncModeInput(event.target.value); setConfigDirty(true) },
                    },
                    h('option', { value: 'reactor' }, '合并构建（默认）'),
                    h('option', { value: 'parallel' }, '并行构建（2 线程）'),
                    h('option', { value: 'legacy' }, '原有方式')), true),
                    field('JVM 内存', h('select', {
                      id: 'f10-jvm-memory-mode', ref: jvmMemoryModeRef, value: jvmMemoryForm.mode,
                      'aria-describedby': 'f10-jvm-memory-help',
                      onChange: event => changeJvmMemoryMode(event.target.value),
                    }, h('option', { value: 'inherit' }, '沿用现有配置'),
                    h('option', { value: 'custom' }, '自定义（按 MB 填写）'),
                    h('option', { value: 'advanced' }, '高级参数')), true),
                    jvmMemoryForm.mode === 'custom' ? JVM_MEMORY_FIELDS.map(item => field(item.label, h('input', {
                      type: 'number', id: 'f10-jvm-' + item.id, min: item.min, step: 1,
                      value: jvmMemoryForm.values[item.key] || '', placeholder: '留空沿用现有配置',
                      onChange: event => setJvmMemoryForm(current => ({
                        ...current, values: { ...current.values, [item.key]: event.target.value },
                      })),
                    }), false, item.key)) : null,
                    jvmMemoryForm.mode === 'advanced' ? field('JVM 内存参数', h('input', {
                      type: 'text', spellCheck: false, id: 'f10-jvm-memory-options',
                      value: jvmMemoryForm.raw, placeholder: '-Xms、-Xmx、-XX:MetaspaceSize=',
                      onChange: event => setJvmMemoryForm(current => ({ ...current, raw: event.target.value })),
                    }), true) : null,
                    h('span', { id: 'f10-jvm-memory-help', className: 'f10-cfg-sub f10-field--full' },
                      '1024 MB = 1 GB。留空的项目沿用现有配置，保存后在当前应用下次启动或重启时生效。'),
                    field('后端调试端口（本面板偏好）', h('input', {
                      type: 'number', min: 1, max: 65535, value: debugPortInput,
                      placeholder: `留空跟随 :${globalDefaultDebugPort}（被占自动顺延）`,
                      onChange: event => { setDebugPortInput(event.target.value); setConfigDirty(true) },
                    })),
                    field('JRebel Agent 文件', h('input', {
                      type: 'text',
                      value: jrebelJarInput,
                      placeholder: configDraft.maven?.toolchain?.jrebelJar || '可填写匹配 JDK 的 DLL 或发行包中的 jrebel.jar',
                      onChange: event => { setJrebelJarInput(event.target.value); setConfigDirty(true) },
                    }))),
                  h('span', { className: 'f10-cfg-sub' },
                    `rebel.xml：${configDraft.maven?.hasRebelXml ? '已检测到' : '未检测到'}`))
                  : h('section', { key: 'gradle', className: 'f10-cfg-card' },
                    h('div', { className: 'f10-cfg-card-head' },
                      h('span', { className: 'f10-cfg-title' }, '构建与运行端口'),
                      h('span', { className: 'f10-cfg-sub' }, 'gradle.properties / 运行参数')),
                    h('div', { className: 'f10-form-grid' },
                      field('工程默认 packageProfile', h('select', {
                        value: configDraft.gradle.defaultProfile,
                        disabled: !(project.profiles || []).length,
                        onChange: event => updateDraft('gradle', 'defaultProfile', event.target.value),
                      },
                      h('option', { value: '' }, '未指定'),
                      (project.profiles || []).map(value => h('option', { key: value, value }, value)))),
                      field('复合构建白名单 (includeBuilds)', h('input', {
                        type: 'text', value: configDraft.gradle.includeBuilds, placeholder: '逗号分隔同级源码工程名，留空引入全部',
                        onChange: event => updateDraft('gradle', 'includeBuilds', event.target.value),
                      })),
                      field('后端调试端口（本面板偏好）', h('input', {
                        type: 'number', min: 1, max: 65535, value: debugPortInput,
                        placeholder: `留空跟随 :${globalDefaultDebugPort}（被占自动顺延）`,
                        onChange: event => { setDebugPortInput(event.target.value); setConfigDirty(true) },
                      })))),
              )
              return cards
            })() : null) : null,

          activeTab === 'raw' ? h('div', { className: 'f10-body', style: { gap: '8px' } },
            h('div', { className: 'f10-cfg-bar' },
              h('div', { className: 'f10-inline-field', style: { flex: '1 1 220px' } },
                h('label', { htmlFor: 'f10-raw-file' }, '配置文件'),
                h('select', {
                  id: 'f10-raw-file',
                  value: rawFileId,
                  disabled: rawLoading || rawSaving,
                  onChange: event => setRawFileId(event.target.value),
                }, configFiles.map(file => h('option', { key: file.id, value: file.id }, `${file.id} · ${file.label}`))),
                currentRawMeta?.sensitive ? h('span', { className: 'f10-badge f10-badge--warn' }, '含凭证') : null),
              h('div', { style: { display: 'flex', gap: '8px' } },
                h('button', {
                  type: 'button', className: 'f10-btn f10-btn--sm', disabled: rawLoading || rawSaving,
                  onClick: () => { void loadRawFile(project, rawFileId, true) },
                }, icon('refresh'), '重新加载'),
                h('button', {
                  type: 'button', className: 'f10-btn f10-btn--sm f10-btn--primary',
                  disabled: rawLoading || rawSaving,
                  onClick: () => { void saveRawConfig() },
                }, icon('save'), rawSaving ? '保存中…' : '保存文件'))),
            rawNotice ? h('div', {
              className: 'f10-notice ' + (rawNotice.type === 'error' ? 'f10-notice--error' : 'f10-notice--ok'),
            }, rawNotice.text) : null,
            h('textarea', {
              className: 'f10-editor',
              'aria-label': '配置文件内容',
              spellCheck: false,
              disabled: rawLoading,
              value: rawLoading ? '正在读取…' : rawContent,
              onChange: event => { setRawContent(event.target.value); setRawNotice(null) },
            })) : null)
        }
      }

      // 模态框渲染（添加文件夹 / 清理与恢复文件夹）
      const liveStatus = h('div', { role: 'status', 'aria-live': 'polite', className: 'f10-sr-only' }, liveAnnouncement)
      let modalNode = null
      if (cleanDialog && effectiveViewMode === 'app' && project?.directory === cleanDialog.directory) {
        const closeCleanDialog = () => {
          setCleanDialog(null)
          mavenButtonRef.current?.focus()
        }
        modalNode = h('div', {
          className: 'f10-modal-backdrop',
          onClick: event => { if (event.target === event.currentTarget) closeCleanDialog() },
        },
        h('div', {
          className: 'f10-modal', role: 'dialog', 'aria-modal': true, 'aria-labelledby': 'f10-maven-clean-title',
          onKeyDown: event => {
            if (event.key === 'Escape') { event.stopPropagation(); closeCleanDialog() }
          },
        },
        h('div', { className: 'f10-modal-head' }, h('h3', { id: 'f10-maven-clean-title' }, '清理缓存并重新编译')),
        h('div', { className: 'f10-modal-body' },
          h('div', null, '仅清理编译缓存（target 目录），不会删除源码和配置文件；完成后需手动启动服务。'),
          h('ol', { className: 'f10-maven-targets' },
            cleanDialog.modules.map(module => h('li', { key: module.directory || module.name, title: module.directory },
              h('strong', null, module.name),
              h('span', { className: 'f10-maven-target-action' },
                ' · ', module.packaging === 'pom' ? '安装父工程配置' : '清理并重装本地模块'),
              ' ',
              h('code', { className: 'f10-maven-cmd' }, module.packaging === 'pom' ? '-N install -DskipTests' : 'clean install -DskipTests'))),
            h('li', { title: cleanDialog.directory },
              h('strong', null, cleanDialog.name),
              h('span', { className: 'f10-maven-target-action' },
                ' · 清理并重新编译 · 配置：', cleanDialog.profileLabel || '工程默认配置'),
              ' ',
              h('code', { className: 'f10-maven-cmd' }, 'clean compile'))),
          h('label', { className: 'f10-toggle' },
            h('input', {
              type: 'checkbox', checked: cleanDialog.updateSnapshots,
              onChange: event => {
                const checked = event.target.checked
                setCleanDialog(current => ({ ...current, updateSnapshots: checked }))
              },
            }), '同时强制联网拉取最新远程依赖（Maven -U）')),
        h('div', { className: 'f10-modal-foot' },
          h('button', { type: 'button', className: 'f10-btn', autoFocus: true, onClick: closeCleanDialog }, '取消'),
          h('button', {
            type: 'button', className: 'f10-btn f10-btn--primary', disabled: busy || appActive || appStatus === 'stopping' || f9Building,
            onClick: () => {
              setCleanDialog(null)
              void act('clean-modules', {
                profile: cleanDialog.profile, updateSnapshots: cleanDialog.updateSnapshots, openLogs: true,
                expectedModules: cleanDialog.modules.map(module => module.directory),
              })
            },
          }, '确认重建'))))
      } else if (modalMode === 'add') {
        modalNode = h('div', {
          className: 'f10-modal-backdrop',
          onClick: event => { if (event.target === event.currentTarget) setModalMode('') },
        },
        h('div', { className: 'f10-modal', role: 'dialog', 'aria-label': '添加项目文件夹' },
          h('div', { className: 'f10-modal-head' },
            h('h3', null, '添加项目文件夹'),
            h('button', { type: 'button', className: 'f10-btn f10-btn--sm', onClick: () => setModalMode('') }, icon('close'), '关闭')),
          h('div', { className: 'f10-modal-body' },
            field('本地项目文件夹绝对路径', h('input', {
              type: 'text',
              value: addPathInput,
              placeholder: '填写项目文件夹的完整路径',
              onChange: event => { setAddPathInput(event.target.value); setModalError('') },
              onKeyDown: event => { if (event.key === 'Enter') void addFolder() },
            }), true),
            h('div', { style: { fontSize: '12px', color: 'var(--f10-faint)' } },
              '将自动扫描该目录下包含的 F10（Gradle）、F9（Maven/Tomcat7）及配套或独立的 Web 前端工程；若该路径曾被清理隐藏，将直接恢复展示。'),
            modalError ? h('div', { className: 'f10-notice f10-notice--error' }, modalError) : null),
          h('div', { className: 'f10-modal-foot' },
            h('button', { type: 'button', className: 'f10-btn', onClick: () => setModalMode('') }, '取消'),
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--primary',
              disabled: modalBusy || !addPathInput.trim(),
              onClick: () => { void addFolder() },
            }, modalBusy ? '扫描中…' : '扫描并加入列表'))))
      } else if (modalMode === 'clean') {
        const selectedCleanPaths = assembledFolders
          .filter(f => f.activeCount === 0 && cleanChecked[normKey(f.path)])
          .map(f => f.path)
        modalNode = h('div', {
          className: 'f10-modal-backdrop',
          onClick: event => { if (event.target === event.currentTarget) setModalMode('') },
        },
        h('div', { className: 'f10-modal', role: 'dialog', 'aria-label': '清理与管理文件夹' },
          h('div', { className: 'f10-modal-head' },
            h('h3', null, '清理与管理文件夹'),
            h('button', { type: 'button', className: 'f10-btn f10-btn--sm', onClick: () => setModalMode('') }, icon('close'), '关闭')),
          h('div', { className: 'f10-modal-body' },
            h('div', { className: 'f10-notice f10-notice--info' },
              '安全提示：清理仅将文件夹移出插件展示列表，不会删除本地磁盘上的任何文件；手动添加的目录移出后直接移除记录。'),
            modalError ? h('div', { className: 'f10-notice f10-notice--error' }, modalError) : null,

            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
              h('strong', { style: { fontSize: '12.5px' } }, `当前列表中的文件夹 (${assembledFolders.length})`),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm f10-btn--danger',
                disabled: modalBusy || !selectedCleanPaths.length,
                onClick: () => { void removeFolders(selectedCleanPaths) },
              }, `批量移出选中 (${selectedCleanPaths.length})`)),
            h('div', { className: 'f10-clean-list' },
              assembledFolders.length ? assembledFolders.map(f => {
                const key = normKey(f.path)
                const isAct = f.activeCount > 0
                return h('div', { key: f.path, className: 'f10-clean-row' },
                  h('label', {
                    style: {
                      display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1,
                      cursor: isAct ? 'not-allowed' : 'pointer', opacity: isAct ? 0.7 : 1,
                    },
                  },
                  h('input', {
                    type: 'checkbox',
                    disabled: isAct,
                    checked: Boolean(!isAct && cleanChecked[key]),
                    onChange: event => setCleanChecked(prev => ({ ...prev, [key]: event.target.checked })),
                  }),
                  h('div', { style: { minWidth: 0, flex: 1 } },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('strong', { style: { fontSize: '12.5px' } }, f.name),
                      h('span', { className: 'f10-badge' }, `${f.apps.length} 应用`),
                      f.source === 'custom' ? h('span', { className: 'f10-badge f10-badge--accent' }, '手动添加') : null,
                      isAct ? h('span', { className: 'f10-badge f10-badge--ok' }, '运行中 · 需先停止才可移出') : null),
                    h('div', { className: 'f10-path', title: f.path }, f.path))),
                  h('button', {
                    type: 'button',
                    className: 'f10-btn f10-btn--sm f10-btn--danger',
                    disabled: modalBusy || isAct,
                    onClick: () => { void removeFolders(f.path, f.name) },
                  }, '移出'))
              }) : h('div', { className: 'f10-clean-row', style: { color: 'var(--f10-faint)' } }, '当前列表为空。')),

            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginTop: '4px' } },
              h('strong', { style: { fontSize: '12.5px' } }, `已清理 / 已隐藏的扫描文件夹 (${hiddenFolders.length})`),
              hiddenTotal > 0 ? h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                disabled: modalBusy,
                onClick: () => { void restoreFolders('all') },
              }, '全部恢复') : null),
            h('div', { className: 'f10-clean-list' },
              hiddenFolders.length ? hiddenFolders.map(hf => h('div', { key: hf.path, className: 'f10-clean-row' },
                h('div', { style: { minWidth: 0, flex: 1 } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
                    h('strong', { style: { fontSize: '12.5px' } }, hf.name),
                    h('span', { className: 'f10-badge' }, `${hf.appCount} 应用`)),
                  h('div', { className: 'f10-path', title: hf.path }, hf.path)),
                h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm f10-btn--primary',
                  disabled: modalBusy,
                  onClick: () => { void restoreFolders(hf.path) },
                }, '恢复'))) : h('div', { className: 'f10-clean-row', style: { color: 'var(--f10-faint)' } }, '暂无已清理的扫描目录。')),

            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginTop: '4px' } },
              h('strong', { style: { fontSize: '12.5px' } }, `已清理 / 已隐藏的单个应用 (${hiddenApps.length})`)),
            h('div', { className: 'f10-clean-list' },
              hiddenApps.length ? hiddenApps.map(ha => h('div', { key: ha.path, className: 'f10-clean-row' },
                h('div', { style: { minWidth: 0, flex: 1 } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                    h('strong', { style: { fontSize: '12.5px' } }, ha.name),
                    h('span', { className: 'f10-badge ' + frameworkBadgeClass(ha.framework) }, frameworkLabels[ha.framework] || 'F10'),
                    ha.groupName ? h('span', { className: 'f10-badge' }, ha.groupName) : null,
                    ha.port ? h('span', { style: { font: '11px Consolas,monospace', color: 'var(--f10-faint)' } }, `:${ha.port}`) : null),
                  h('div', { className: 'f10-path', title: ha.path }, ha.path)),
                h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm f10-btn--primary',
                  disabled: modalBusy,
                  onClick: () => { void restoreApps(ha.path) },
                }, '恢复'))) : h('div', { className: 'f10-clean-row', style: { color: 'var(--f10-faint)' } }, '暂无已隐藏的单个应用。')))))
      } else if (modalMode === 'settings') {
        const resMap = envData?.resolved || {}
        const missingItems = envSummary?.missingItems || []
        const missingByKey = new Map(missingItems.map(item => [item.key, item]))

        const renderEnvField = (section, key, label, placeholderHint, { fullWidth = true, required = true } = {}) => {
          const fullKey = `${section}.${key}`
          const info = resMap[section]?.[key] || {}
          const missingEntry = missingByKey.get(fullKey) || null
          const isRelevantMissing = Boolean(missingEntry) && info.status !== 'manual' && info.status !== 'auto'
          const draftVal = envDraft?.[section]?.[key] ?? ''
          const status = info.status || (required || isRelevantMissing ? 'missing' : 'optional-empty')

          let badgeText = '未配置（可选）'
          let badgeCls = ''
          if (status === 'manual') {
            badgeText = '已手动指定' + (info.version ? ` · ${info.version}` : '')
            badgeCls = 'f10-badge--accent'
          } else if (status === 'auto') {
            badgeText = '已自动探测' + (info.version ? ` · ${info.version}` : '')
            badgeCls = 'f10-badge--ok'
          } else if (status === 'invalid') {
            badgeText = '路径无效'
            badgeCls = 'f10-badge--warn'
          } else if (isRelevantMissing) {
            badgeText = '当前工程需要 · 未探测到'
            badgeCls = 'f10-badge--warn'
          } else if (status === 'missing') {
            badgeText = required ? '未探测到，请维护' : '未探测到（可选）'
            badgeCls = required ? 'f10-badge--warn' : ''
          }

          const isFocus = envFocusKey === fullKey
          const placeholder = info.detected ? `自动探测：${info.detected}` : placeholderHint
          const appsText = missingEntry?.apps?.length ? missingEntry.apps.slice(0, 3).join('、') + (missingEntry.apps.length > 3 ? ` 等 ${missingEntry.apps.length} 个工程` : '') : ''

          return h('div', {
            key: fullKey,
            'data-env-key': fullKey,
            className: 'f10-field'
              + (fullWidth ? ' f10-field--full' : '')
              + (isRelevantMissing || status === 'invalid' ? ' f10-env-field--warn' : '')
              + (isFocus ? ' f10-env-field--focus' : ''),
          },
          h('div', { className: 'f10-field-label' },
            h('span', null, label),
            h('span', { className: 'f10-badge ' + badgeCls }, badgeText)),
          h('div', { className: 'f10-input-group' },
            h('input', {
              type: 'text',
              value: draftVal,
              disabled: envLoading || envSaving,
              placeholder,
              onChange: event => updateEnvDraft(section, key, event.target.value),
            }),
            draftVal ? h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--sm',
              disabled: envLoading || envSaving,
              title: '清空手动配置并恢复自动探测',
              onClick: () => updateEnvDraft(section, key, ''),
            }, '恢复探测') : null),
          info.status === 'invalid' && info.message
            ? h('div', { className: 'f10-env-hint f10-env-hint--err' }, info.message)
            : (isRelevantMissing
              ? h('div', { className: 'f10-env-hint f10-env-hint--warn' },
                (fullKey === 'f10.javaHome' && envDraft?.f10?.gradleLauncher)
                  ? '保存后将自动尝试从上方 Gradle 启动脚本推导 JDK 21'
                  : (appsText ? `影响工程：${appsText}（请填写可执行文件路径）` : (info.message || '当前工程需要此项，请手动维护')))
              : (draftVal && info.detected
                ? h('div', { className: 'f10-env-hint' }, `自动探测备用路径：${info.detected}`)
                : null)))
        }

        const sectionHasIssue = section => {
          if (missingItems.some(m => m.key.startsWith(section + '.'))) return true
          const map = resMap[section] || {}
          return Object.values(map).some(item => item?.status === 'invalid')
        }

        const envCards = [
          {
            id: 'f10',
            hasIssue: sectionHasIssue('f10'),
            node: h('section', {
              key: 'f10',
              className: 'f10-cfg-card' + (sectionHasIssue('f10') ? ' f10-cfg-card--warn' : ''),
            },
            h('div', { className: 'f10-cfg-card-head' },
              h('span', { className: 'f10-cfg-title' }, 'F10 运行与调试环境（Gradle / JDK 21）'),
              h('span', { className: 'f10-cfg-sub' }, '不注入 JAVA_HOME')),
            h('div', { className: 'f10-form-grid' },
              renderEnvField('f10', 'gradleLauncher', 'Gradle 启动脚本 / 命令', '填写脚本路径或 PATH 中的 Gradle 命令', { required: true }),
              renderEnvField('f10', 'javaHome', 'JDK 21 目录（用于内置 jdb / jstack 调试）', '填写包含 bin\\java.exe 的 JDK 21 目录', { required: false }))),
          },
          {
            id: 'f9',
            hasIssue: sectionHasIssue('f9'),
            node: h('section', {
              key: 'f9',
              className: 'f10-cfg-card' + (sectionHasIssue('f9') ? ' f10-cfg-card--warn' : ''),
            },
            h('div', { className: 'f10-cfg-card-head' },
              h('span', { className: 'f10-cfg-title' }, 'F9 运行环境（JDK 8 / Maven / JRebel）'),
              h('span', { className: 'f10-cfg-sub' }, '单项目可在「项目配置」单独覆写')),
            h('div', { className: 'f10-form-grid' },
              renderEnvField('f9', 'javaHome', 'JDK 8 目录 (JAVA_HOME)', '填写包含 bin\\java.exe 的 JDK 8 目录', { required: true }),
              renderEnvField('f9', 'mavenBin', 'Maven 可执行文件 (mvn.bat / mvn.cmd)', '填写脚本路径或 PATH 中的 Maven 命令', { required: true }),
              renderEnvField('f9', 'mavenSettings', '全局 Maven settings.xml（可选）', '留空使用 Maven 默认配置', { required: false }),
              renderEnvField('f9', 'jrebelJar', 'JRebel Agent 文件（可选）', '填写匹配 JDK 的 DLL 或发行包中的 jrebel.jar', { required: false }))),
          },
          {
            id: 'frontend',
            hasIssue: sectionHasIssue('frontend'),
            node: h('section', {
              key: 'frontend',
              className: 'f10-cfg-card' + (sectionHasIssue('frontend') ? ' f10-cfg-card--warn' : ''),
            },
            h('div', { className: 'f10-cfg-card-head' },
              h('span', { className: 'f10-cfg-title' }, 'Web 前端环境（Node 包管理器）'),
              h('span', { className: 'f10-cfg-sub' }, '留空优先自动查找系统 PATH')),
            h('div', { className: 'f10-form-grid' },
              renderEnvField('frontend', 'pnpmBin', 'pnpm 命令 (pnpm.cmd)', '留空从 PATH 探测 pnpm.cmd', { required: false }),
              renderEnvField('frontend', 'npmBin', 'npm 命令 (npm.cmd)', '留空从 PATH 探测 npm.cmd', { required: false }),
              renderEnvField('frontend', 'yarnBin', 'yarn 命令 (yarn.cmd)', '留空从 PATH 探测 yarn.cmd', { required: false }))),
          },
          {
            id: 'defaults',
            hasIssue: false,
            node: h('section', { key: 'defaults', className: 'f10-cfg-card' },
              h('div', { className: 'f10-cfg-card-head' },
                h('span', { className: 'f10-cfg-title' }, '通用默认偏好')),
              h('div', { className: 'f10-form-grid' },
                field('默认断点调试端口', h('input', {
                  type: 'number',
                  min: 1,
                  max: 65535,
                  disabled: envLoading || envSaving,
                  value: envDraft?.defaults?.debugPort ?? 5005,
                  onChange: event => updateEnvDraft('defaults', 'debugPort', event.target.value),
                })))),
          },
        ]
        // 把当前存在缺失或错误的环境分组卡片置顶，点进弹窗第一眼即可见
        const orderedCards = [
          ...envCards.filter(c => c.hasIssue),
          ...envCards.filter(c => !c.hasIssue),
        ].map(c => c.node)

        const scanCandidates = envScanResult ? [
          ...(envScanResult.f10Gradle || []).map(item => ({
            key: `f10.gradleLauncher:${item.path}`,
            section: 'f10',
            fieldKey: 'gradleLauncher',
            badge: 'F10 Gradle',
            path: item.path,
            extra: item.deducedJavaHome ? `配套 JDK ${item.deducedJavaVersion || 21}: ${item.deducedJavaHome}` : (item.sourceHint || ''),
          })),
          ...(envScanResult.f10Java21 || []).map(item => ({
            key: `f10.javaHome:${item.path}`,
            section: 'f10',
            fieldKey: 'javaHome',
            badge: `JDK ${item.version || 21}`,
            path: item.path,
            extra: item.hasJdb ? '含 jdb/jstack 调试器' : '',
          })),
          ...(envScanResult.f9Java8 || []).map(item => ({
            key: `f9.javaHome:${item.path}`,
            section: 'f9',
            fieldKey: 'javaHome',
            badge: `JDK ${item.version || 8}`,
            path: item.path,
            extra: '',
          })),
          ...(envScanResult.f9Maven || []).map(item => ({
            key: `f9.mavenBin:${item.path}`,
            section: 'f9',
            fieldKey: 'mavenBin',
            badge: 'F9 Maven',
            path: item.path,
            extra: '',
          })),
          ...(envScanResult.f9Jrebel || []).map(item => ({
            key: `f9.jrebelJar:${item.path}`,
            section: 'f9',
            fieldKey: 'jrebelJar',
            badge: 'JRebel',
            path: item.path,
            extra: item.sourceHint || '',
          })),
        ] : []

        const hasQuickFixCandidate = Boolean(
          envScanResult && (
            (missingByKey.has('f10.gradleLauncher') && envScanResult.f10Gradle?.length)
            || (missingByKey.has('f10.javaHome') && (envScanResult.f10Gradle?.[0]?.deducedJavaHome || envScanResult.f10Java21?.length))
            || (missingByKey.has('f9.javaHome') && envScanResult.f9Java8?.length)
            || (missingByKey.has('f9.mavenBin') && envScanResult.f9Maven?.length)
          ),
        )

        modalNode = h('div', {
          className: 'f10-modal-backdrop',
          onClick: event => { if (event.target === event.currentTarget) setModalMode('') },
        },
        h('div', { className: 'f10-modal f10-modal--wide', role: 'dialog', 'aria-label': '全局环境配置' },
          h('div', { className: 'f10-modal-head' },
            h('h3', null, '全局环境配置（默认先探测，探测不到再维护）'),
            h('button', { type: 'button', className: 'f10-btn f10-btn--sm', onClick: () => setModalMode('') }, icon('close'), '关闭')),
          h('div', { className: 'f10-modal-body', ref: envBodyRef },
            missingItems.length > 0 ? h('div', { className: 'f10-env-alert', role: 'status' },
              h('div', { className: 'f10-env-alert-title' },
                h('span', null, `当前工作区有 ${missingItems.length} 项所需运行环境未探测到（已置顶标黄）：`),
                h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm f10-btn--primary',
                  disabled: envLoading || envSaving || envScanning,
                  title: '仅扫描当前机器盘符根目录 1-2 层工具目录，不修改系统环境变量',
                  onClick: () => { void scanGlobalEnvironment() },
                }, icon('search'), envScanning ? '正在浅层扫描…' : '一键扫描本机工具目录')),
              missingItems.map(item => h('div', { key: item.key, className: 'f10-env-alert-row' },
                h('div', { style: { minWidth: 0, flex: 1 } },
                  h('strong', null, item.label),
                  item.apps?.length ? h('span', { style: { color: 'var(--f10-faint)', marginLeft: '6px' } },
                    `影响工程：${item.apps.slice(0, 3).join('、')}${item.apps.length > 3 ? ` 等 ${item.apps.length} 个` : ''}`) : null),
                h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm f10-btn--primary',
                  onClick: () => focusEnvField(item.key),
                }, '定位填写'))))
              : (!envLoading && envData ? h('div', { className: 'f10-notice f10-notice--ok' },
                '当前工作区所需本机环境已全部自动探测就绪，留空即可自动使用；如需指定其它版本可在此覆写。') : null),
            scanCandidates.length > 0 ? h('div', { className: 'f10-env-scan', role: 'region', 'aria-label': '本机浅层扫描结果' },
              h('div', { className: 'f10-env-scan-title' },
                h('span', null, `已扫描 ${(envScanResult.scannedRoots || []).join('、')} 根下浅层目录（耗时 ${envScanResult.durationMs || 0}ms），发现 ${scanCandidates.length} 项候选：`),
                hasQuickFixCandidate ? h('button', {
                  type: 'button',
                  className: 'f10-btn f10-btn--sm f10-btn--primary',
                  disabled: envSaving || envScanning,
                  onClick: () => applyRecommendedScan(true),
                }, icon('bolt'), '一键填入缺失项并保存') : null),
              scanCandidates.map(cand => {
                const alreadySet = (envDraft?.[cand.section]?.[cand.fieldKey] || '') === cand.path
                return h('div', { key: cand.key, className: 'f10-env-alert-row' },
                  h('div', { style: { minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('span', { className: 'f10-badge f10-badge--accent' }, cand.badge),
                      h('span', { style: { fontFamily: 'Consolas, monospace', wordBreak: 'break-all' } }, cand.path)),
                    cand.extra ? h('span', { className: 'f10-env-hint' }, cand.extra) : null),
                  h('button', {
                    type: 'button',
                    className: 'f10-btn f10-btn--sm' + (alreadySet ? '' : ' f10-btn--primary'),
                    disabled: envSaving || envScanning || alreadySet,
                    onClick: () => {
                      updateEnvDraft(cand.section, cand.fieldKey, cand.path)
                      focusEnvField(`${cand.section}.${cand.fieldKey}`)
                    },
                  }, alreadySet ? '已填入' : '填入'))
              })) : null,
            h('div', { className: 'f10-notice f10-notice--info' },
              h('span', null, '规则：留空即走本机自动探测；F10 启动直接执行指定脚本，绝不修改或注入系统默认的 JDK 8 JAVA_HOME。' + (envData?.storePath ? ` 配置文件：${envData.storePath}` : ''))),
            envNotice ? h('div', {
              className: 'f10-notice ' + (envNotice.type === 'error' ? 'f10-notice--error' : 'f10-notice--ok'),
              role: envNotice.type === 'error' ? 'alert' : 'status',
            }, envNotice.text) : null,
            envLoading && !envDraft ? h('div', { style: { padding: '16px', color: 'var(--f10-faint)' } }, '正在探测本机环境…')
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } }, orderedCards)),
          h('div', { className: 'f10-modal-foot' },
            h('button', {
              type: 'button',
              className: 'f10-btn',
              disabled: envLoading || envSaving || envScanning,
              title: '仅扫描当前机器盘符根目录 1-2 层工具目录，不修改系统环境变量',
              onClick: () => { void scanGlobalEnvironment() },
            }, icon('search'), envScanning ? '浅层扫描中…' : '扫描本机目录'),
            h('button', {
              type: 'button',
              className: 'f10-btn',
              disabled: envLoading || envSaving || envScanning,
              onClick: () => { void loadGlobalSettings(true) },
            }, icon('refresh'), envLoading ? '探测中…' : '重新探测'),
            h('button', {
              type: 'button',
              className: 'f10-btn',
              onClick: () => setModalMode(''),
            }, '关闭'),
            h('button', {
              type: 'button',
              className: 'f10-btn f10-btn--primary',
              disabled: envLoading || envSaving || envScanning || !envDraft,
              onClick: () => { void saveGlobalSettings() },
            }, icon('save'), envSaving ? '校验保存中…' : '保存并生效'))))
      } else if (modalMode === 'monitor') {
        const needle = monitorSearch.trim().toLowerCase()
        const matchPortItem = p => {
          if (!needle) return true
          const roleText = p.role === 'debug' ? '调试 debug' : p.role === 'frontend' ? '前端 frontend' : '应用 backend'
          const hay = [
            `:${p.port}`,
            String(p.port || ''),
            p.projectName || '',
            p.conflictProcess || '',
            p.conflictPid ? `pid ${p.conflictPid}` : '',
            roleText,
          ].join(' ').toLowerCase()
          return hay.includes(needle)
        }
        const filteredConflicts = conflictPorts.filter(matchPortItem)
        const filteredUsed = usedPorts.filter(matchPortItem)
        const filteredIdle = idlePorts.filter(matchPortItem)
        const tabOrder = ['ports', 'active']
        const monitorPanelProps = tab => ({
          role: 'tabpanel',
          id: monitorId + '-' + tab + '-panel',
          'aria-labelledby': monitorId + '-' + tab + '-tab',
        })
        const onTabKeyDown = (event, idx) => {
          let nextIdx = -1
          if (event.key === 'ArrowRight') nextIdx = (idx + 1) % tabOrder.length
          else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + tabOrder.length) % tabOrder.length
          else if (event.key === 'Home') nextIdx = 0
          else if (event.key === 'End') nextIdx = tabOrder.length - 1
          if (nextIdx >= 0) {
            event.preventDefault()
            const nextId = tabOrder[nextIdx]
            setMonitorTab(nextId)
            monTabRefs.current[nextId]?.focus()
          }
        }
        const renderPortRow = (p, isIdle = false) => {
          const projObj = projectByDir.get(p.projectDirectory)
          const roleLabel = p.role === 'debug' ? '调试' : p.role === 'frontend' ? '前端' : '应用'
          return h('div', { key: `${isIdle ? 'idle' : 'used'}-${p.port}`, className: 'f10-mon-row' },
            h('button', {
              type: 'button',
              className: 'f10-mon-row-main',
              disabled: !projObj,
              onClick: () => {
                if (projObj) {
                  closeMonitorModal()
                  selectApp(projObj, 'logs')
                }
              },
            },
            h('span', { className: 'f10-tabular', style: { font: '700 12px Consolas,monospace', minWidth: '48px' } }, `:${p.port}`),
            h('span', { className: 'f10-badge' }, roleLabel),
            h('span', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, p.projectName || (isIdle ? '项目' : '服务')),
            p.sharedCount > 1 ? h('span', { className: 'f10-badge' }, `等 ${p.sharedCount} 个工程共用`) : null),
            isIdle
              ? h('span', { style: { fontSize: '11.5px', color: 'var(--f10-faint)', flex: 'none' } }, '空闲')
              : h('span', {
                style: {
                  fontSize: '11.5px',
                  fontWeight: 600,
                  color: p.state === 'managed_debug' ? 'var(--f10-accent)' : 'var(--f10-ok)',
                  flex: 'none',
                },
              }, p.state === 'managed_debug' ? '● 调试' : '● 运行'))
        }

        const cpuColor = cpuTone === 'bad' ? 'var(--f10-bad)' : cpuTone === 'warn' ? 'var(--f10-warn)' : 'var(--f10-accent)'
        const memColor = memTone === 'bad' ? 'var(--f10-bad)' : memTone === 'warn' ? 'var(--f10-warn)' : 'var(--f10-accent)'

        modalNode = h('dialog', {
          ref: monitorDialogRef,
          className: 'f10-modal f10-modal--wide f10-monitor-dialog',
          role: 'dialog',
          'aria-label': '运行监控与端口排查',
          'aria-modal': 'true',
          onClose: () => setModalMode(current => current === 'monitor' ? '' : current),
          onClick: event => { if (event.target === event.currentTarget) closeMonitorModal() },
        },
          liveStatus,
          h('div', { className: 'f10-modal-head' },
            h('h3', null, '运行监控与端口排查'),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--sm',
                disabled: portScanLoading,
                onClick: () => {
                  void loadPortScan(true).then(res => {
                    if (res) announceLive(`端口排查完成，发现 ${res.summary?.conflictCount || 0} 处冲突`)
                  })
                },
              }, icon('refresh'), portScanLoading ? '排查中…' : '刷新排查'),
              h('button', { type: 'button', className: 'f10-btn f10-btn--sm', autoFocus: true, onClick: closeMonitorModal }, icon('close'), '关闭'))),
          h('div', { className: 'f10-modal-body' },
            monitorNotice ? h('div', {
              className: 'f10-notice ' + (
                monitorNotice.type === 'error' ? 'f10-notice--error'
                  : monitorNotice.type === 'ok' ? 'f10-notice--ok' : 'f10-notice--info'
              ),
              role: monitorNotice.type === 'error' ? 'alert' : 'status',
            }, monitorNotice.text) : null,

            h('div', { className: 'f10-mon-metrics', role: 'region', 'aria-label': '本机资源概览' },
              h('div', { className: 'f10-mon-metric-card' },
                h('div', { className: 'f10-mon-metric-head' },
                  h('span', { style: { fontWeight: 600 } }, 'CPU 使用率', cpuDetail ? h('span', { style: { color: 'var(--f10-faint)', fontWeight: 400, marginLeft: '6px' } }, cpuDetail) : null),
                  h('strong', { className: 'f10-tabular', style: { color: cpuColor } }, `${cpuPct}%`)),
                h('progress', {
                  className: 'f10-res-meter',
                  'aria-label': '本机 CPU 使用率',
                  value: cpuPct,
                  max: 100,
                  style: { '--meter-color': cpuColor },
                })),
              h('div', { className: 'f10-mon-metric-card' },
                h('div', { className: 'f10-mon-metric-head' },
                  h('span', { style: { fontWeight: 600 } }, '内存使用率', memDetail ? h('span', { style: { color: 'var(--f10-faint)', fontWeight: 400, marginLeft: '6px' } }, memDetail) : null),
                  h('strong', { className: 'f10-tabular', style: { color: memColor } }, `${memPct}%`)),
                h('progress', {
                  className: 'f10-res-meter',
                  'aria-label': '本机内存使用率',
                  value: memPct,
                  max: 100,
                  style: { '--meter-color': memColor },
                }))),

            h('div', { className: 'f10-mon-toolbar' },
              h('div', { className: 'f10-mon-tabs', role: 'tablist', 'aria-label': '监控视图' },
                h('button', {
                  ref: el => { monTabRefs.current.ports = el },
                  type: 'button',
                  role: 'tab',
                  className: 'f10-mon-tab',
                  id: monitorId + '-ports-tab',
                  'aria-controls': monitorId + '-ports-panel',
                  tabIndex: monitorTab === 'ports' ? 0 : -1,
                  'aria-selected': monitorTab === 'ports' ? 'true' : 'false',
                  onClick: () => setMonitorTab('ports'),
                  onKeyDown: event => onTabKeyDown(event, 0),
                }, '端口排查', h('span', {
                  className: 'f10-tabular',
                  style: { color: conflictPorts.length ? 'var(--f10-warn)' : 'var(--f10-faint)' },
                }, conflictPorts.length ? `(${conflictPorts.length}冲突)` : `(${usedPorts.length}占 / ${allScannedPorts.length})`)),
                h('button', {
                  ref: el => { monTabRefs.current.active = el },
                  type: 'button',
                  role: 'tab',
                  className: 'f10-mon-tab',
                  id: monitorId + '-active-tab',
                  'aria-controls': monitorId + '-active-panel',
                  tabIndex: monitorTab === 'active' ? 0 : -1,
                  'aria-selected': monitorTab === 'active' ? 'true' : 'false',
                  onClick: () => setMonitorTab('active'),
                  onKeyDown: event => onTabKeyDown(event, 1),
                }, '服务状态', h('span', { className: 'f10-tabular', style: { color: 'var(--f10-accent)' } },
                  `(${activeServiceCount} 运行${failedServiceCount ? ` · ${failedServiceCount} 失败` : ''})`))),
              monitorTab === 'ports' ? h('div', { className: 'f10-search', style: { width: 'min(260px, 100%)' } },
                icon('search'),
                h('input', {
                  type: 'search',
                  'aria-label': '搜索端口、工程或进程',
                  placeholder: '搜端口、工程名、进程或 PID…',
                  value: monitorSearch,
                  onChange: event => setMonitorSearch(event.target.value),
                })) : null),

            h('div', { ...monitorPanelProps(monitorTab === 'ports' ? 'active' : 'ports'), hidden: true }),
            monitorTab === 'ports' ? h('div', { ...monitorPanelProps('ports'), tabIndex: 0, className: 'f10-mon-section', style: { gap: '10px' } },
              filteredConflicts.length ? h('div', { className: 'f10-mon-section' },
                h('div', { className: 'f10-mon-section-title' },
                  h('span', { style: { color: 'var(--f10-warn)' } }, `端口冲突 (${filteredConflicts.length})`),
                  h('span', { style: { fontWeight: 400 } }, '按端口号去重合并；如多工程共用同一端口请勿同时启动')),
                filteredConflicts.map(p => {
                  const projObj = projectByDir.get(p.projectDirectory)
                  return h('div', { key: `c-${p.port}`, className: 'f10-mon-row f10-mon-row--warn' },
                    h('div', { style: { minWidth: 0, flex: '1 1 auto', display: 'flex', flexDirection: 'column', gap: '3px' } },
                      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                        h('span', { className: 'f10-tabular', style: { font: '700 12.5px Consolas,monospace', color: 'var(--f10-warn)' } }, `:${p.port}`),
                        h('span', { style: { fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, p.projectName || '工作区端口'),
                        p.sharedCount > 1 ? h('span', { className: 'f10-badge f10-badge--warn' }, `等 ${p.sharedCount} 个工程共用`) : null),
                      h('div', { style: { fontSize: '12px', color: 'var(--f10-warn)' } },
                        `外部占用：${p.conflictProcess} (PID ${p.conflictPid})`)),
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flex: 'none' } },
                      projObj ? h('button', {
                        type: 'button',
                        className: 'f10-btn f10-btn--sm',
                        onClick: () => {
                          closeMonitorModal()
                          selectApp(projObj, 'logs')
                        },
                      }, '查看工程') : null,
                      h('button', {
                        type: 'button',
                        className: 'f10-btn f10-btn--sm f10-btn--danger',
                        disabled: killPortBusy,
                        'aria-label': `释放被 ${p.conflictProcess} 占用的端口 ${p.port}`,
                        onClick: () => setPendingKillPort(p),
                      }, '释放端口')))
                })) : null,

              filteredUsed.length ? h('div', { className: 'f10-mon-section' },
                h('div', { className: 'f10-mon-section-title' }, `工作台占用端口 (${filteredUsed.length})`),
                filteredUsed.map(p => renderPortRow(p, false))) : null,

              filteredIdle.length ? (needle
                ? h('div', { className: 'f10-mon-section' },
                  h('div', { className: 'f10-mon-section-title' }, `空闲端口 (${filteredIdle.length})`),
                  filteredIdle.map(p => renderPortRow(p, true)))
                : h('details', { className: 'f10-smooth-details', style: { border: '1px solid var(--f10-line)', borderRadius: '8px', background: 'var(--f10-surface)' } },
                  h('summary', null, icon('chevron'), `查看其余 ${filteredIdle.length} 个空闲工作区端口`),
                  h('div', { style: { padding: '6px 8px 8px', display: 'flex', flexDirection: 'column', gap: '5px', borderTop: '1px solid var(--f10-line)' } },
                    filteredIdle.map(p => renderPortRow(p, true))))) : null,

              (!filteredConflicts.length && !filteredUsed.length && !filteredIdle.length)
                ? h('div', { className: 'f10-empty', style: { padding: '16px', textAlign: 'center' } },
                  needle ? '没有匹配的端口、工程或进程。' : '当前未扫描到工作区端口。') : null)
              : h('div', { ...monitorPanelProps('active'), tabIndex: 0, className: 'f10-mon-section' },
                activeOrFailed.length ? activeOrFailed.map(app => {
                  const rt = app.runtime || {}
                  const isAct = Boolean(rt.active)
                  const elMs = getRunElapsedMs(rt, nowMs)
                  const elText = formatDurationLabel(elMs)
                  const curStage = (rt.stages || []).find(s => s.status === 'running') || (rt.stages || []).find(s => s.status === 'failed')
                  const slowWarn = (rt.status === 'starting' || rt.status === 'waiting-debugger')
                    && rt.lastTiming?.lastDurationMs && elMs !== null && elMs > rt.lastTiming.lastDurationMs
                  return h('div', {
                    key: app.directory,
                    className: 'f10-mon-row',
                    'data-selected': project?.directory === app.directory ? 'true' : 'false',
                  },
                  h('button', {
                    type: 'button',
                    className: 'f10-mon-row-main',
                    onClick: () => {
                      closeMonitorModal()
                      selectApp(app, 'logs')
                    },
                  },
                  h('span', { className: 'f10-dot', 'data-state': rt.status }),
                  h('span', { className: 'f10-badge ' + frameworkBadgeClass(app.framework) }, frameworkLabels[app.framework] || 'F10'),
                  h('span', { style: { minWidth: 0, flex: '1 1 auto' } },
                    h('span', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
                      h('span', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, app.name),
                      h('span', { className: 'f10-tabular', style: { fontFamily: 'Consolas,monospace', fontSize: '11.5px', color: 'var(--f10-faint)', flex: 'none' } }, `:${app.port ?? '?'}`)),
                    curStage ? h('span', { style: { display: 'block', fontSize: '11.5px', color: 'var(--f10-faint)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                      curStage.label) : null)),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flex: 'none' } },
                    elText ? h('span', {
                      className: 'f10-tabular',
                      style: {
                        font: '600 11.5px Consolas,monospace',
                        color: slowWarn ? 'var(--f10-warn)' : rt.status === 'failed' ? 'var(--f10-bad)' : rt.status === 'running' ? 'var(--f10-ok)' : 'var(--f10-accent)',
                      },
                    }, elText) : null,
                    h('button', {
                      type: 'button',
                      className: 'f10-btn f10-btn--sm ' + (isAct ? 'f10-btn--danger' : 'f10-btn--primary'),
                      'aria-label': `${isAct ? '停止' : '重试启动'} ${app.name}`,
                      disabled: busy || rt.status === 'stopping',
                      onClick: () => {
                        if (!isAct) closeMonitorModal()
                        void act(isAct ? 'stop' : 'start', { project: app, openLogs: !isAct })
                      },
                    }, isAct ? '停止' : '启动')))
                }) : h('div', { className: 'f10-empty', style: { padding: '16px', textAlign: 'center' } },
                  '当前无运行中或异常服务；在左侧列表启动项目后，可在此集中查看运行状态与耗时。'))),
          h('div', { className: 'f10-modal-foot', style: { justifyContent: 'space-between' } },
            h('span', { className: 'f10-tabular', style: { fontSize: '11.5px', color: 'var(--f10-faint)' } },
              `最近扫描 ${portScanData?.scannedAt ? formatIsoTime(portScanData.scannedAt) : '—'} · 共 ${allScannedPorts.length} 个工作区端口`),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
              h('button', {
                type: 'button',
                className: 'f10-btn',
                disabled: portScanLoading,
                onClick: () => {
                  void loadPortScan(true).then(res => {
                    if (res) announceLive(`端口排查完成，发现 ${res.summary?.conflictCount || 0} 处冲突`)
                  })
                },
              }, icon('refresh'), portScanLoading ? '排查中…' : '刷新排查'),
              h('button', {
                type: 'button',
                className: 'f10-btn f10-btn--primary',
                onClick: closeMonitorModal,
              }, '关闭'))))
      }

      const toastNode = toast && (toast.placement !== 'sidebar' || !visibleSidebar || inDebugMode) ? h('div', { className: 'f10-toast', role: 'status' },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', fontWeight: 700 } },
          h('span', { style: { color: toast.type === 'error' ? 'var(--f10-bad)' : toast.type === 'ok' ? 'var(--f10-ok)' : 'var(--f10-ink)' } }, toast.title),
          h('button', { type: 'button', className: 'f10-mini-btn f10-mini-btn--ghost', onClick: () => setToast(null) }, '×')),
        toast.message ? h('div', { style: { color: 'var(--f10-faint)' } }, toast.message) : null,
        (toast.undo || toast.actionUrl || toast.onFocusApp) ? h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '6px', flexWrap: 'wrap' } },
          toast.onFocusApp ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm',
            onClick: () => {
              toast.onFocusApp()
              setToast(null)
            },
          }, toast.focusLabel || '查看日志') : null,
          toast.actionUrl ? h('a', {
            className: 'f10-btn f10-btn--sm f10-btn--success',
            href: toast.actionUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, icon('external'), '打开访问 ↗') : null,
          toast.undo ? h('button', {
            type: 'button',
            className: 'f10-btn f10-btn--sm f10-btn--primary',
            onClick: () => { void toast.undo() },
          }, '撤销移出') : null) : null) : null

      const inspectPopNode = hoverInspect ? h('div', {
        className: 'f10-dbg-pop',
        role: 'dialog',
        'aria-label': `变量检视 ${hoverInspect.expr}`,
        style: { left: `${hoverInspect.x}px`, top: `${hoverInspect.y}px` },
        onMouseEnter: () => {
          if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current)
        },
        onMouseLeave: () => {
          hoverCloseTimerRef.current = setTimeout(() => setHoverInspect(null), 220)
        },
      },
      h('div', { className: 'f10-dbg-pop-head' },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: '1 1 auto' } },
          hoverInspect.history?.length ? h('button', {
            type: 'button',
            className: 'f10-mini-btn f10-mini-btn--ghost',
            title: '返回上一层表达式',
            onClick: () => {
              const prevExpr = hoverInspect.history[hoverInspect.history.length - 1]
              const nextHist = hoverInspect.history.slice(0, -1)
              void openInspectPopup(prevExpr, { left: hoverInspect.x, top: hoverInspect.y, bottom: hoverInspect.y - 6 }, { history: nextHist })
            },
          }, '←') : null,
          h('strong', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, hoverInspect.expr)),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flex: 'none' } },
          (hoverInspect.value || hoverInspect.summary) ? h('button', {
            type: 'button',
            className: 'f10-mini-btn f10-mini-btn--ghost',
            title: '复制检视结果',
            onClick: () => {
              void navigator.clipboard?.writeText?.(`${hoverInspect.expr} = ${hoverInspect.value || hoverInspect.summary}`)
            },
          }, icon('copy')) : null,
          h('button', {
            type: 'button',
            className: 'f10-mini-btn f10-mini-btn--ghost',
            'aria-label': '关闭变量检视',
            onClick: () => setHoverInspect(null),
          }, '×'))),
      h('div', { className: 'f10-dbg-pop-body f10-scroller' },
        hoverInspect.loading ? h('span', { style: { color: 'var(--f10-faint)' } }, '正在读取变量详情…') : null,
        hoverInspect.error ? h('span', { style: { color: 'var(--f10-warn)' } }, hoverInspect.error) : null,
        !hoverInspect.loading && !hoverInspect.error
          ? h('div', { className: 'f10-dbg-pop-val' }, hoverInspect.fields?.length ? hoverInspect.summary : (hoverInspect.value || hoverInspect.summary || '(无值)'))
          : null,
        hoverInspect.fields?.length ? hoverInspect.fields.map((f, i) => {
          const drillable = isObjectRefValue(f.value)
          return h('button', {
            key: `${f.name}-${i}`,
            type: 'button',
            className: 'f10-dbg-pop-field' + (drillable ? ' f10-dbg-pop-field--link' : ''),
            disabled: !drillable,
            title: drillable ? `点击展开 ${hoverInspect.expr}.${f.name}` : undefined,
            onClick: () => {
              if (!drillable) return
              const nextExpr = `${hoverInspect.expr}.${f.name}`
              void openInspectPopup(nextExpr, { left: hoverInspect.x, top: hoverInspect.y, bottom: hoverInspect.y - 6 }, {
                history: [...(hoverInspect.history || []), hoverInspect.expr],
              })
            },
          },
          h('span', { className: 'f10-dbg-k' }, (drillable ? '▸ ' : '') + f.name),
          h('span', { className: 'f10-dbg-v' }, f.value))
        }) : null,
        hoverInspect.truncated ? h('span', { style: { fontSize: '11px', color: 'var(--f10-faint)' } }, '字段较多，仅展示前 60 项') : null)) : null

      return h('section', {
        ref: panelRef,
        className: 'f10-panel',
        'data-theme': darkTheme ? 'dark' : 'light',
        'aria-label': 'Epoint 运行面板',
      },
        toastNode,
        inspectPopNode,
        modalNode,
        h(UpdateNotice, { updates, hasRunningProjects: activeRuns.length > 0 }),
        !monitorModalOpen ? liveStatus : null,
        h('dialog', {
          ref: killDialogRef,
          className: 'f10-dlg',
          'aria-labelledby': 'f10-kill-dlg-title',
          onClose: event => {
            const dlg = event.currentTarget
            const rv = dlg.returnValue
            dlg.returnValue = ''
            const targetItem = pendingKillPort
            setPendingKillPort(null)
            if (rv === 'confirm' && targetItem) {
              void confirmKillExternalPort(targetItem)
            }
          },
        },
        h('form', { method: 'dialog', style: { padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' } },
            h('h1', { id: 'f10-kill-dlg-title', style: { margin: 0, fontSize: '14px', fontWeight: 700, color: 'var(--f10-bad)' } }, '确认释放外部占用端口？'),
            h('button', { type: 'submit', value: 'cancel', 'aria-label': '关闭确认弹窗', className: 'f10-mini-btn f10-mini-btn--ghost' }, '×')),
          h('p', { style: { margin: 0, fontSize: '12.5px', lineHeight: 1.55, color: 'var(--f10-faint)' } },
            pendingKillPort
              ? `即将结束外部进程 ${pendingKillPort.conflictProcess} (PID ${pendingKillPort.conflictPid}) 以释放本地端口 :${pendingKillPort.port}（对应工程「${pendingKillPort.projectName || '工作区项目'}」）。若该进程仍有未保存任务会被强制中断，请确认是否继续。`
              : ''),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', paddingTop: '8px', borderTop: '1px solid var(--f10-line)' } },
            h('button', { type: 'submit', value: 'cancel', autoFocus: true, className: 'f10-btn f10-btn--sm' }, '取消'),
            h('button', { type: 'submit', value: 'confirm', className: 'f10-btn f10-btn--sm f10-btn--danger' }, '确认结束并释放')))),
        h('dialog', {
          ref: removeFolderDialogRef,
          className: 'f10-dlg',
          'aria-labelledby': 'f10-rm-folder-dlg-title',
          onClose: event => {
            const dlg = event.currentTarget
            const rv = dlg.returnValue
            dlg.returnValue = ''
            const targetFolder = pendingRemoveFolder
            setPendingRemoveFolder(null)
            if (rv === 'confirm' && targetFolder) {
              void removeFolders(targetFolder.path, targetFolder.name)
            }
          },
        },
        h('form', { method: 'dialog', style: { padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' } },
            h('h3', { id: 'f10-rm-folder-dlg-title', style: { margin: 0, fontSize: '14px', fontWeight: 700, color: 'var(--f10-bad)' } }, '确认从列表移出文件夹？'),
            h('button', { type: 'submit', value: 'cancel', 'aria-label': '关闭确认弹窗', className: 'f10-mini-btn f10-mini-btn--ghost' }, '×')),
          h('p', { style: { margin: 0, fontSize: '12.5px', lineHeight: 1.55, color: 'var(--f10-faint)' } },
            pendingRemoveFolder
              ? `即将从列表移出文件夹「${pendingRemoveFolder.name}」（包含 ${pendingRemoveFolder.appCount} 个应用，路径：${pendingRemoveFolder.path}）。此操作不会删除本地磁盘文件，后续可随时通过「清理」或「+ 添加」恢复。`
              : ''),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', paddingTop: '8px', borderTop: '1px solid var(--f10-line)' } },
            h('button', { type: 'submit', value: 'cancel', autoFocus: true, className: 'f10-btn f10-btn--sm' }, '取消'),
            h('button', { type: 'submit', value: 'confirm', className: 'f10-btn f10-btn--sm f10-btn--danger' }, '确认移出')))),
        h('div', { className: 'f10-shell' + (visibleSidebar ? '' : ' f10-shell--single') },
          visibleSidebar ? sidebar : null,
          mainContent))
    }

    return {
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
        }, () => h(Panel, { updates })))

        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view', id: 'f10-runner', order: 45, label: () => 'Epoint 运行',
        }, props => {
          const sessionId = props?.sessionId || props?.scope?.sessionId || ''
          return h(Panel, { key: sessionId, sessionId, updates })
        }))
      },
    }
  },
})
