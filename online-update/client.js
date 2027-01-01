(function () {
    'use strict';

    const PACKAGE_NAME = 'auto-acl';
    const NS = 'autoAclUpdate';
    const COOKIE_NAME = 'auto_acl_update_config';
    const COOKIE_ATTRIBUTES = 'Path=/; Max-Age=31536000; SameSite=Strict';
    const ALLOWED_INTERVAL_HOURS = Object.freeze([4, 6, 8, 12, 24]);
    const DEFAULT_CONFIG = Object.freeze({ enabled: true, intervalHours: 8 });
    const INITIAL_DELAY_MS = 30_000;
    const HOUR_MS = 3_600_000;
    const NO_RESULT = Object.freeze({
        currentVersion: null,
        latestVersion: null,
        lastCheckedAt: null,
        failureReason: null,
    });

    const MESSAGES = Object.freeze({
        zh: Object.freeze({
            title: '自动检查更新',
            description: '自动检查只定期只读查询 npm registry 的稳定版本，不会下载、安装或切换版本。',
            enabledLabel: '启用自动检查',
            intervalLabel: '检查间隔',
            intervalOption: '{hours} 小时',
            initialDelayHint: '首次检查在启动后 30 秒进行；之后按所选间隔检查。自动检查只查询，不安装更新。',
            configRetentionNote: '仅保存自动检查开关和间隔；检查结果不会持久化。',
            configSaveFailed: '配置未保存：浏览器拒绝了 Cookie 写入或回读不一致。已保留原设置。',
            statusLabel: '自动检查状态',
            currentVersionLabel: '当前版本',
            latestVersionLabel: '最新可更新稳定版',
            lastCheckedAtLabel: '最后检查时间',
            failureReasonLabel: '失败原因',
            notAvailable: '无',
            notChecked: '尚未检查',
            phaseIdle: '等待首次检查',
            phaseChecking: '正在检查',
            phaseUpToDate: '已是最新',
            phaseUpdateAvailable: '可更新到 {version}',
            phaseError: '检查失败',
            phaseDisabled: '自动检查已关闭',
            phaseUnavailable: '无法自动检查',
            reasonPermissionDenied: '缺少插件管理器查询权限，未发起检查。',
            reasonNotRegistry: '当前安装不是 registry 安装，无法由插件检查更新。',
            reasonNotInstalled: '未找到已安装的 auto-acl。',
            reasonRemoteUnavailable: '插件管理器查询服务不可用。',
            reasonInvalidResponse: '插件管理器返回了无法识别的版本数据。',
        }),
        en: Object.freeze({
            title: 'Automatic update checks',
            description: 'Automatic checks only read stable versions from the configured npm registry. They never download, install, or switch versions.',
            enabledLabel: 'Enable automatic checks',
            intervalLabel: 'Check interval',
            intervalOption: '{hours} hours',
            initialDelayHint: 'The first check runs 30 seconds after startup, then at the selected interval. Automatic checks only query; they do not install updates.',
            configRetentionNote: 'Only the automatic-check switch and interval are saved. Check results are not persisted.',
            configSaveFailed: 'Configuration not saved: the browser rejected the cookie write or read-back did not match. The previous setting was kept.',
            statusLabel: 'Automatic check status',
            currentVersionLabel: 'Current version',
            latestVersionLabel: 'Latest stable update',
            lastCheckedAtLabel: 'Last checked',
            failureReasonLabel: 'Failure reason',
            notAvailable: 'None',
            notChecked: 'Not checked yet',
            phaseIdle: 'Waiting for the first check',
            phaseChecking: 'Checking',
            phaseUpToDate: 'Up to date',
            phaseUpdateAvailable: 'Update available: {version}',
            phaseError: 'Check failed',
            phaseDisabled: 'Automatic checks are off',
            phaseUnavailable: 'Automatic checks unavailable',
            reasonPermissionDenied: 'Permission to query the plugin manager is missing; no check was started.',
            reasonNotRegistry: 'This installation is not a registry installation, so the plugin cannot check for updates.',
            reasonNotInstalled: 'The installed auto-acl bundle was not found.',
            reasonRemoteUnavailable: 'The plugin manager query service is unavailable.',
            reasonInvalidResponse: 'The plugin manager returned version data that could not be recognized.',
        }),
    });

    function isAllowedInterval(value) {
        return Number.isInteger(value) && ALLOWED_INTERVAL_HOURS.includes(value);
    }

    function configEqual(left, right) {
        return left.enabled === right.enabled && left.intervalHours === right.intervalHours;
    }

    function cookieValue(cookie, name) {
        if (typeof cookie !== 'string')
            return null;
        for (const part of cookie.split(';')) {
            const separator = part.indexOf('=');
            if (separator < 0)
                continue;
            if (part.slice(0, separator).trim() === name)
                return part.slice(separator + 1).trim();
        }
        return null;
    }

    function parseConfigCookie(cookie) {
        const value = cookieValue(cookie, COOKIE_NAME);
        if (value === null)
            return { present: false, valid: false, config: null };
        try {
            const parsed = JSON.parse(decodeURIComponent(value));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
                return { present: true, valid: false, config: null };
            const keys = Object.keys(parsed);
            if (keys.length !== 2 || !Object.hasOwn(parsed, 'enabled') || !Object.hasOwn(parsed, 'intervalHours'))
                return { present: true, valid: false, config: null };
            if (typeof parsed.enabled !== 'boolean' || !isAllowedInterval(parsed.intervalHours))
                return { present: true, valid: false, config: null };
            return {
                present: true,
                valid: true,
                config: Object.freeze({ enabled: parsed.enabled, intervalHours: parsed.intervalHours }),
            };
        } catch (_) {
            return { present: true, valid: false, config: null };
        }
    }

    function loadConfig() {
        try {
            if (typeof document === 'undefined' || !document)
                return DEFAULT_CONFIG;
            const parsed = parseConfigCookie(document.cookie);
            return parsed.valid ? parsed.config : DEFAULT_CONFIG;
        } catch (_) {
            return DEFAULT_CONFIG;
        }
    }

    function persistConfig(config) {
        try {
            if (typeof document === 'undefined' || !document)
                return false;
            const value = encodeURIComponent(JSON.stringify({
                enabled: config.enabled,
                intervalHours: config.intervalHours,
            }));
            document.cookie = `${COOKIE_NAME}=${value}; ${COOKIE_ATTRIBUTES}`;
            const readBack = parseConfigCookie(document.cookie);
            return readBack.present && readBack.valid && configEqual(readBack.config, config);
        } catch (_) {
            return false;
        }
    }

    function translate(t, key, params) {
        if (typeof t === 'function') {
            try {
                const text = t(key, params);
                if (typeof text === 'string')
                    return text;
            } catch (_) {
                // Fall back to the bundled dictionary when the slot translator is unavailable.
            }
        }
        const template = MESSAGES.zh[key] || key;
        if (!params)
            return template;
        return template.replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(params, name) ? String(params[name]) : match);
    }

    function phaseText(state, t) {
        switch (state.phase) {
            case 'idle': return translate(t, 'phaseIdle');
            case 'checking': return translate(t, 'phaseChecking');
            case 'up-to-date': return translate(t, 'phaseUpToDate');
            case 'update-available': return translate(t, 'phaseUpdateAvailable', { version: state.latestVersion || '' });
            case 'error': return translate(t, 'phaseError');
            case 'disabled': return translate(t, 'phaseDisabled');
            case 'unavailable': return translate(t, 'phaseUnavailable');
            default: return String(state.phase);
        }
    }

    function failureText(reason, t) {
        const keys = {
            'permission-denied': 'reasonPermissionDenied',
            'not-registry': 'reasonNotRegistry',
            'not-installed': 'reasonNotInstalled',
            'remote-unavailable': 'reasonRemoteUnavailable',
            'invalid-response': 'reasonInvalidResponse',
        };
        return keys[reason] ? translate(t, keys[reason]) : String(reason);
    }

    function phaseColor(phase) {
        switch (phase) {
            case 'up-to-date': return 'var(--dsw-alias-state-success-primary)';
            case 'update-available': return 'var(--dsw-alias-brand-primary)';
            case 'error': return 'var(--dsw-alias-state-error-primary)';
            case 'unavailable': return 'var(--dsw-alias-state-warn-primary)';
            case 'checking': return 'var(--dsw-alias-brand-primary)';
            default: return 'var(--dsw-alias-label-secondary)';
        }
    }

    function failureMessage(error, fallback) {
        if (typeof error === 'string' && error.trim())
            return error.trim();
        if (error && typeof error.message === 'string' && error.message.trim())
            return error.message.trim();
        if (error && typeof error.code === 'string' && error.code.trim())
            return error.code.trim();
        return fallback;
    }

    window.__ModuleLoader__.load({
        id: PACKAGE_NAME,
        factory(require) {
            const React = require('react');
            const h = React.createElement;

            const panelStyle = {
                boxSizing: 'border-box',
                display: 'grid',
                gap: '12px',
                margin: '12px 0',
                padding: '16px',
                border: '0.5px solid var(--dsw-alias-border-l1)',
                borderRadius: '12px',
                background: 'var(--dsw-alias-bg-layer-1)',
                color: 'var(--dsw-alias-label-primary)',
                fontFamily: 'var(--dsw-font-family)',
                fontSize: '13px',
                lineHeight: '1.6',
            };
            const headingStyle = { margin: 0, fontSize: '14px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' };
            const secondaryStyle = { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' };
            const controlRowStyle = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px 16px' };
            const labelStyle = { display: 'inline-flex', alignItems: 'center', gap: '8px', color: 'var(--dsw-alias-label-primary)' };
            const selectStyle = {
                minHeight: '28px',
                padding: '2px 8px',
                border: '0.5px solid var(--dsw-alias-border-l1)',
                borderRadius: '6px',
                background: 'var(--dsw-alias-bg-layer-1)',
                color: 'var(--dsw-alias-label-primary)',
                font: 'inherit',
            };
            const statusListStyle = { display: 'grid', gap: '6px', margin: 0 };
            const statusRowStyle = { display: 'grid', gridTemplateColumns: 'minmax(120px, max-content) minmax(0, 1fr)', gap: '12px' };
            const termStyle = { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontWeight: 400 };
            const valueStyle = { margin: 0, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' };
            const errorStyle = { margin: 0, color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px' };
            const badgeStyle = {
                display: 'inline-flex',
                alignItems: 'center',
                padding: '1px 8px',
                border: '0.5px solid var(--dsw-alias-border-l1)',
                borderRadius: '999px',
                background: 'var(--dsw-alias-bg-layer-1)',
                fontFamily: 'var(--dsw-font-family)',
                fontSize: '12px',
                lineHeight: '18px',
                whiteSpace: 'nowrap',
            };

            function formatCheckedAt(value) {
                try {
                    return new Date(value).toLocaleString();
                } catch (_) {
                    return String(value);
                }
            }

            function UpdateConfigPanel(props) {
                const state = props.useUpdateState(snapshot => snapshot);
                if (props.view !== 'page')
                    return null;
                const t = (key, params) => translate(props.t, key, params);
                const statusRow = (key, label, value) => h('div', { key, style: statusRowStyle },
                    h('dt', { style: termStyle }, label),
                    h('dd', { style: valueStyle }, value));
                const checked = state.lastCheckedAt === null
                    ? t('notChecked')
                    : formatCheckedAt(state.lastCheckedAt);
                const reason = state.failureReason === null
                    ? t('notAvailable')
                    : failureText(state.failureReason, t);
                return h('section', {
                    style: panelStyle,
                    'aria-label': t('title'),
                    'data-auto-acl-update-config': '',
                },
                    h('h3', { style: headingStyle }, t('title')),
                    h('p', { style: secondaryStyle }, t('description')),
                    h('div', { style: controlRowStyle },
                        h('label', { style: labelStyle },
                            h('input', {
                                type: 'checkbox',
                                role: 'switch',
                                checked: state.enabled,
                                'aria-label': t('enabledLabel'),
                                style: { accentColor: 'var(--dsw-alias-brand-primary)' },
                                onChange: event => { props.setEnabled(Boolean(event.target.checked)); },
                            }),
                            h('span', null, t('enabledLabel'))),
                        h('label', { style: labelStyle },
                            h('span', null, t('intervalLabel')),
                            h('select', {
                                style: selectStyle,
                                value: String(state.intervalHours),
                                'aria-label': t('intervalLabel'),
                                onChange: event => { props.setIntervalHours(Number(event.target.value)); },
                            }, ALLOWED_INTERVAL_HOURS.map(hours => h('option', {
                                key: String(hours),
                                value: String(hours),
                            }, t('intervalOption', { hours: String(hours) })))))),
                    h('p', { style: secondaryStyle }, t('initialDelayHint')),
                    h('p', { style: secondaryStyle }, t('configRetentionNote')),
                    state.configError ? h('p', { role: 'alert', style: errorStyle }, t('configSaveFailed')) : null,
                    h('div', null,
                        h('h4', { style: headingStyle }, t('statusLabel')),
                        h('dl', { style: statusListStyle },
                            statusRow('phase', t('statusLabel'), phaseText(state, t)),
                            statusRow('current', t('currentVersionLabel'), state.currentVersion || t('notAvailable')),
                            statusRow('latest', t('latestVersionLabel'), state.latestVersion || t('notAvailable')),
                            statusRow('checked', t('lastCheckedAtLabel'), checked),
                            statusRow('failure', t('failureReasonLabel'), reason))));
            }

            function UpdateBadge(props) {
                const state = props.useUpdateState(snapshot => snapshot);
                const subject = props.subject;
                if (!subject || subject.kind !== 'bundle' || !subject.pkg || subject.pkg.name !== PACKAGE_NAME)
                    return null;
                const t = (key, params) => translate(props.t, key, params);
                return h('span', {
                    role: 'status',
                    'aria-live': 'polite',
                    'data-auto-acl-update-badge': '',
                    style: { ...badgeStyle, color: phaseColor(state.phase) },
                }, phaseText(state, t));
            }

            return {
                inject: ['slots', 'locale', 'remote', 'remote.pluginManager', 'remoteAccess'],
                apply(ctx) {
                    const loaded = loadConfig();
                    let config = { enabled: loaded.enabled, intervalHours: loaded.intervalHours };
                    let disposed = false;
                    let timerId = null;
                    let timerKind = null;
                    let inFlight = false;
                    let controller = null;
                    let epoch = 0;
                    let accessReady = false;
                    const access = { bundles: false, versions: false };
                    const listeners = new Set();
                    const disposers = [];
                    let state = Object.freeze({
                        enabled: config.enabled,
                        intervalHours: config.intervalHours,
                        phase: config.enabled ? 'unavailable' : 'disabled',
                        ...NO_RESULT,
                        failureReason: config.enabled ? 'permission-denied' : null,
                        configError: null,
                    });

                    function publish(patch) {
                        if (disposed)
                            return;
                        state = Object.freeze({ ...state, ...patch });
                        for (const listener of Array.from(listeners)) {
                            try {
                                listener();
                            } catch (_) {
                                // A subscriber cannot break scheduling or teardown.
                            }
                        }
                    }

                    const store = {
                        getSnapshot() {
                            return state;
                        },
                        subscribe(listener) {
                            if (disposed || typeof listener !== 'function')
                                return () => {};
                            listeners.add(listener);
                            return () => { listeners.delete(listener); };
                        },
                    };

                    function clearTimer() {
                        if (timerId !== null) {
                            const handle = timerId;
                            timerId = null;
                            timerKind = null;
                            try {
                                clearTimeout(handle);
                            } catch (_) {
                                // The handle is already forgotten; a stale callback still checks its epoch.
                            }
                        } else {
                            timerKind = null;
                        }
                    }

                    function abortCurrent() {
                        const active = controller;
                        controller = null;
                        if (active) {
                            try {
                                active.abort();
                            } catch (_) {
                                // An abort implementation failure must not keep the old run active.
                            }
                        }
                    }

                    function invalidate() {
                        epoch += 1;
                        clearTimer();
                        abortCurrent();
                        inFlight = false;
                    }

                    function runIsActive(runEpoch) {
                        return !disposed && runEpoch === epoch && config.enabled && accessReady;
                    }

                    function armTimer(kind, delay, runEpoch) {
                        if (disposed || runEpoch !== epoch || timerId !== null)
                            return;
                        timerKind = kind;
                        timerId = setTimeout(() => {
                            if (disposed || runEpoch !== epoch)
                                return;
                            timerId = null;
                            timerKind = null;
                            if (!config.enabled || !accessReady || inFlight)
                                return;
                            runCheck();
                        }, delay);
                    }

                    function armFresh(clearConfigError) {
                        epoch += 1;
                        clearTimer();
                        abortCurrent();
                        inFlight = false;
                        const runEpoch = epoch;
                        const configError = clearConfigError ? null : state.configError;
                        if (disposed)
                            return;
                        if (!config.enabled) {
                            publish({
                                enabled: false,
                                intervalHours: config.intervalHours,
                                phase: 'disabled',
                                ...NO_RESULT,
                                failureReason: null,
                                configError,
                            });
                            return;
                        }
                        if (!accessReady) {
                            publish({
                                enabled: true,
                                intervalHours: config.intervalHours,
                                phase: 'unavailable',
                                ...NO_RESULT,
                                failureReason: 'permission-denied',
                                configError,
                            });
                            return;
                        }
                        publish({
                            enabled: true,
                            intervalHours: config.intervalHours,
                            phase: 'idle',
                            ...NO_RESULT,
                            failureReason: null,
                            configError,
                        });
                        if (!runIsActive(runEpoch) || inFlight || timerId !== null)
                            return;
                        armTimer('initial', INITIAL_DELAY_MS, runEpoch);
                    }

                    function schedulePeriodic(runEpoch) {
                        if (!runIsActive(runEpoch) || inFlight || timerId !== null)
                            return;
                        armTimer('periodic', config.intervalHours * HOUR_MS, runEpoch);
                    }

                    function finishRun(runEpoch, patch) {
                        if (!runIsActive(runEpoch))
                            return;
                        inFlight = false;
                        controller = null;
                        publish(patch);
                        if (runIsActive(runEpoch) && !inFlight && timerId === null)
                            schedulePeriodic(runEpoch);
                    }

                    function finishError(runEpoch, reason, currentVersion) {
                        finishRun(runEpoch, {
                            phase: 'error',
                            currentVersion: currentVersion === undefined ? null : currentVersion,
                            latestVersion: null,
                            lastCheckedAt: Date.now(),
                            failureReason: reason || 'unknown-error',
                        });
                    }

                    function finishUnavailable(runEpoch, reason, currentVersion) {
                        finishRun(runEpoch, {
                            phase: 'unavailable',
                            currentVersion: currentVersion === undefined ? null : currentVersion,
                            latestVersion: null,
                            lastCheckedAt: Date.now(),
                            failureReason: reason,
                        });
                    }

                    async function performCheck(runEpoch, signal) {
                        const manager = ctx.remote && ctx.remote.pluginManager;
                        if (!manager || typeof manager.listBundles !== 'function' || typeof manager.listVersions !== 'function') {
                            finishError(runEpoch, 'remote-unavailable');
                            return;
                        }
                        let bundleAnswer;
                        try {
                            bundleAnswer = await ctx.remote.pluginManager.listBundles({ names: [PACKAGE_NAME] });
                        } catch (error) {
                            if (!runIsActive(runEpoch))
                                return;
                            finishError(runEpoch, `request-failed: ${failureMessage(error, 'unknown-error')}`);
                            return;
                        }
                        if (!runIsActive(runEpoch))
                            return;
                        if (!bundleAnswer || bundleAnswer.ok !== true) {
                            finishError(runEpoch, `remote-error: ${failureMessage(bundleAnswer && bundleAnswer.error, 'unknown-error')}`);
                            return;
                        }
                        const bundles = bundleAnswer.value;
                        if (!Array.isArray(bundles)) {
                            finishError(runEpoch, 'invalid-response');
                            return;
                        }
                        const bundle = bundles.find(item => item && item.name === PACKAGE_NAME && item.installed === true);
                        if (!bundle) {
                            finishUnavailable(runEpoch, 'not-installed', null);
                            return;
                        }
                        const installedVersion = typeof bundle.version === 'string' && bundle.version ? bundle.version : null;
                        if (bundle.update !== 'registry') {
                            finishUnavailable(runEpoch, 'not-registry', installedVersion);
                            return;
                        }
                        let versionAnswer;
                        try {
                            versionAnswer = await ctx.remote.pluginManager.listVersions(PACKAGE_NAME, {}, signal);
                        } catch (error) {
                            if (!runIsActive(runEpoch))
                                return;
                            finishError(runEpoch, `request-failed: ${failureMessage(error, 'unknown-error')}`, installedVersion);
                            return;
                        }
                        if (!runIsActive(runEpoch))
                            return;
                        if (!versionAnswer || versionAnswer.ok !== true) {
                            finishError(runEpoch, `remote-error: ${failureMessage(versionAnswer && versionAnswer.error, 'unknown-error')}`, installedVersion);
                            return;
                        }
                        const list = versionAnswer.value;
                        if (!list || typeof list !== 'object') {
                            finishError(runEpoch, 'invalid-response', installedVersion);
                            return;
                        }
                        if (list.status === 'refused') {
                            const problem = typeof list.problem === 'string' && list.problem ? list.problem : 'unknown';
                            const reason = typeof list.reason === 'string' && list.reason ? list.reason : 'no reason supplied';
                            finishError(runEpoch, `refused: ${problem}: ${reason}`, installedVersion);
                            return;
                        }
                        if (list.status !== 'listed' || !Array.isArray(list.versions)) {
                            finishError(runEpoch, 'invalid-response', installedVersion);
                            return;
                        }
                        const currentVersion = typeof list.installed === 'string' && list.installed ? list.installed : installedVersion;
                        const candidate = list.versions.find(item => item && typeof item === 'object'
                            && item.bundle === true
                            && item.prerelease === false
                            && item.deprecated === undefined
                            && item.incompatible === undefined
                            && typeof item.version === 'string' && item.version.length > 0);
                        finishRun(runEpoch, {
                            phase: candidate ? 'update-available' : 'up-to-date',
                            currentVersion,
                            latestVersion: candidate ? candidate.version : null,
                            lastCheckedAt: Date.now(),
                            failureReason: null,
                        });
                    }

                    function runCheck() {
                        if (disposed || inFlight || !config.enabled || !accessReady)
                            return;
                        const runEpoch = epoch;
                        inFlight = true;
                        const activeController = typeof AbortController === 'function' ? new AbortController() : null;
                        controller = activeController;
                        const signal = activeController ? activeController.signal : undefined;
                        publish({
                            phase: 'checking',
                            currentVersion: null,
                            latestVersion: null,
                            lastCheckedAt: null,
                            failureReason: null,
                        });
                        if (!runIsActive(runEpoch) || !inFlight)
                            return;
                        void performCheck(runEpoch, signal).catch(() => {
                            if (runIsActive(runEpoch))
                                finishError(runEpoch, 'request-failed: unknown-error');
                        });
                    }

                    function setEnabled(enabled) {
                        if (disposed || typeof enabled !== 'boolean')
                            return false;
                        const next = { enabled, intervalHours: config.intervalHours };
                        if (!persistConfig(next)) {
                            publish({ configError: 'save-failed' });
                            return false;
                        }
                        const wasEnabled = config.enabled;
                        config = next;
                        if (wasEnabled !== enabled) {
                            if (enabled) {
                                armFresh(true);
                            } else {
                                invalidate();
                                publish({
                                    enabled: false,
                                    intervalHours: config.intervalHours,
                                    phase: 'disabled',
                                    ...NO_RESULT,
                                    failureReason: null,
                                    configError: null,
                                });
                            }
                        } else {
                            publish({
                                enabled: config.enabled,
                                intervalHours: config.intervalHours,
                                configError: null,
                            });
                        }
                        return true;
                    }

                    function setIntervalHours(hours) {
                        if (disposed || !isAllowedInterval(hours))
                            return false;
                        const next = { enabled: config.enabled, intervalHours: hours };
                        if (!persistConfig(next)) {
                            publish({ configError: 'save-failed' });
                            return false;
                        }
                        config = next;
                        publish({
                            enabled: config.enabled,
                            intervalHours: config.intervalHours,
                            configError: null,
                        });
                        if (!disposed && runIsActive(epoch) && !inFlight && timerKind === 'periodic' && timerId !== null) {
                            clearTimer();
                            epoch += 1;
                            schedulePeriodic(epoch);
                        }
                        return true;
                    }

                    function managerChanged() {
                        if (disposed)
                            return;
                        const wasInFlight = inFlight;
                        if (wasInFlight) {
                            epoch += 1;
                            clearTimer();
                            abortCurrent();
                            inFlight = false;
                        }
                        const cleared = { ...NO_RESULT };
                        if (!config.enabled) {
                            publish({ ...cleared, phase: 'disabled', failureReason: null });
                        } else if (!accessReady) {
                            publish({ ...cleared, phase: 'unavailable', failureReason: 'permission-denied' });
                        } else {
                            publish({ ...cleared, phase: 'idle' });
                            if (wasInFlight && runIsActive(epoch) && !inFlight && timerId === null)
                                schedulePeriodic(epoch);
                        }
                    }

                    function updateAccess(key, allowed) {
                        if (disposed)
                            return;
                        const previous = accessReady;
                        access[key] = allowed;
                        const ready = access.bundles && access.versions;
                        if (ready === previous)
                            return;
                        accessReady = ready;
                        if (ready) {
                            if (config.enabled)
                                armFresh(false);
                            else
                                publish({ ...NO_RESULT, phase: 'disabled', failureReason: null });
                        } else {
                            invalidate();
                            if (config.enabled) {
                                publish({
                                    enabled: true,
                                    intervalHours: config.intervalHours,
                                    phase: 'unavailable',
                                    ...NO_RESULT,
                                    failureReason: 'permission-denied',
                                });
                            } else {
                                publish({ ...NO_RESULT, phase: 'disabled', failureReason: null });
                            }
                        }
                    }

                    function watchAccess(action, key) {
                        let outer = null;
                        try {
                            outer = ctx.remoteAccess.whenAccess(action, () => {
                                if (disposed)
                                    return () => {};
                                let cleaned = false;
                                updateAccess(key, true);
                                return () => {
                                    if (cleaned)
                                        return;
                                    cleaned = true;
                                    updateAccess(key, false);
                                };
                            });
                        } catch (_) {
                            updateAccess(key, false);
                        }
                        if (outer !== null && outer !== undefined)
                            disposers.push(outer);
                    }

                    function disposeValue(value, seen) {
                        if (typeof value === 'function') {
                            try {
                                const result = value();
                                if (result && typeof result.then === 'function')
                                    result.catch(() => {});
                            } catch (_) {
                                // Continue releasing the remaining effects.
                            }
                            return;
                        }
                        if (value && typeof value === 'object' && typeof value[Symbol.iterator] === 'function' && !seen.has(value)) {
                            seen.add(value);
                            const items = Array.from(value);
                            for (let index = items.length - 1; index >= 0; index -= 1)
                                disposeValue(items[index], seen);
                        }
                    }

                    function cleanup() {
                        if (disposed)
                            return;
                        disposed = true;
                        epoch += 1;
                        clearTimer();
                        abortCurrent();
                        inFlight = false;
                        const seen = new Set();
                        for (let index = disposers.length - 1; index >= 0; index -= 1)
                            disposeValue(disposers[index], seen);
                        disposers.length = 0;
                        listeners.clear();
                        state = Object.freeze({
                            enabled: config.enabled,
                            intervalHours: config.intervalHours,
                            phase: 'disabled',
                            ...NO_RESULT,
                            failureReason: null,
                            configError: null,
                        });
                    }

                    ctx.effect(() => {
                        disposers.push(ctx.locale.register(NS, MESSAGES));
                        const face = () => ({
                            hooks: { updateState: store },
                            setEnabled,
                            setIntervalHours,
                        });
                        disposers.push(ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
                            name: 'plugins.bundle.config',
                            key: PACKAGE_NAME,
                            locale: NS,
                            inject: face,
                        }, UpdateConfigPanel)));
                        disposers.push(ctx.slots.inject('plugins.detail.badge', () => ctx.slots.register({
                            name: 'plugins.detail.badge',
                            id: `${PACKAGE_NAME}.update-badge`,
                            locale: NS,
                            inject: () => ({ hooks: { updateState: store } }),
                        }, UpdateBadge)));
                        if (ctx.remote && typeof ctx.remote.$on === 'function') {
                            const off = ctx.remote.$on('plugin-manager/changed', managerChanged);
                            if (typeof off === 'function')
                                disposers.push(off);
                        }
                        watchAccess('pluginManager/listBundles', 'bundles');
                        watchAccess('pluginManager/listVersions', 'versions');
                        return cleanup;
                    }, 'auto-acl: online-update');
                },
            };
        },
    });
})();
