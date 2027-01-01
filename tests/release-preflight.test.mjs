import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    REPOSITORY_ROOT,
    REQUIRED_PACKAGE_FILES,
    REQUIRED_REPOSITORY_FILES,
    parseCliArgs,
    readPackageJson,
    runCli,
    validateRelease,
} from '../release-tools/release-preflight.mjs';

const EXPECTED_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const ROOT = REPOSITORY_ROOT;
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));
const pkg = readPackageJson(ROOT);

function mutated(mutator, options = {}) {
    const fixture = clone(pkg);
    mutator(fixture);
    return validateRelease({ packageJson: fixture, ...options });
}

function errorText(errors) {
    return errors.join('\n');
}

test('publishConfig accepts only the exact registry and access pair and rejects every extra key', () => {
    assert.deepEqual(validateRelease({ packageJson: clone(pkg), tag: 'v0.2.0' }), []);
    assert.deepEqual(Object.keys(pkg.publishConfig).sort(), ['access', 'registry']);
    const additions = [
        ['tag', 'next'],
        ['tag', 'latest'],
        ['provenance', true],
        ['provenance', false],
        ['ledger', { directory: '.npm-ledger' }],
        ['registryConfig', 'inherit'],
    ];
    for (const [field, value] of additions) {
        const fixture = clone(pkg);
        fixture.publishConfig[field] = value;
        const errors = validateRelease({ packageJson: fixture, tag: 'v0.2.0' });
        assert.ok(errors.some(error => error.includes('publishConfig must contain only registry') && error.includes('extra keys')), `extra publishConfig.${field} must fail`);
    }
    for (const invalid of [
        null,
        [],
        'https://registry.npmjs.org/',
        true,
        {},
        { registry: 'https://registry.npmjs.org/' },
        { access: 'public' },
        { registry: 'https://registry.npmjs.org/', access: 'restricted' },
    ]) {
        const fixture = clone(pkg);
        fixture.publishConfig = invalid;
        assert.ok(validateRelease({ packageJson: fixture }).some(error => error.includes('publishConfig must contain only registry')));
    }
    const withUndefinedExtra = clone(pkg);
    withUndefinedExtra.publishConfig = { ...withUndefinedExtra.publishConfig, tag: undefined };
    assert.ok(validateRelease({ packageJson: withUndefinedExtra }).some(error => error.includes('publishConfig must contain only registry')), 'an own extra key is rejected even when its value is undefined');
});

test('public package metadata targets a Host-only auto-acl@0.2.0 bundle', () => {
    assert.equal(REPOSITORY_ROOT, EXPECTED_ROOT);
    assert.equal(pkg.name, 'auto-acl');
    assert.equal(pkg.version, '0.2.0');
    assert.equal(Object.hasOwn(pkg, 'private'), false);
    assert.equal(pkg.description, 'Automatic Windows workspace-write ACL preparation for DeepSeek Harness; distributed through npm for DSH native Plugin Manager updates.');
    assert.equal(pkg.license, 'SEE LICENSE IN LICENSE');
    assert.equal(pkg.author, 'Natsume-Anan');
    assert.deepEqual(pkg.repository, {
        type: 'git',
        url: 'git+https://github.com/Natsume-Anan/AUTO-ACL.git',
    });
    assert.equal(pkg.homepage, 'https://github.com/Natsume-Anan/AUTO-ACL#readme');
    assert.deepEqual(pkg.bugs, { url: 'https://github.com/Natsume-Anan/AUTO-ACL/issues' });
    assert.deepEqual(pkg.keywords, ['dsh', 'deepseek-harness', 'dsh-plugin', 'windows', 'acl', 'sandbox']);
    assert.deepEqual(pkg.publishConfig, {
        registry: 'https://registry.npmjs.org/',
        access: 'public',
    });

    assert.equal(pkg.type, 'module');
    assert.equal(pkg.main, './index.js');
    assert.deepEqual(pkg.exports, {
        '.': './index.js',
        './locale/*.json': './locale/*.json',
        './icon': './icon.svg',
        './package.json': './package.json',
    });
    assert.equal(Object.hasOwn(pkg.exports, './client'), false);
    assert.deepEqual(pkg.os, ['win32']);
    assert.deepEqual(pkg.engines, { dsh: '^0.3.0-rc.4' });
    assert.deepEqual(pkg.dsh, {
        bundle: { patch: './cordis.patch.yml' },
    });
    assert.equal(Object.hasOwn(pkg.dsh, 'client'), false);
    assert.ok(fs.statSync(path.join(ROOT, pkg.dsh.bundle.patch)).isFile());
    assert.equal(fs.existsSync(path.join(ROOT, 'online-update')), false);
    assert.equal(pkg.exports['./client'], undefined);
    const license = read('LICENSE');
    assert.match(license, /^MIT \+ No Capture License \(MITNC-1\.1\)\n/);
    assert.match(license, /^SPDX-License-Identifier: LicenseRef-MITNC-1\.1$/m);
    assert.match(license, /^Source-Available License \(Not OSI Open Source\)$/m);
    assert.match(license, /^Copyright \(c\) 2026 Natsume-Anan$/m);
    for (const marker of [
        '1. NOTICE, CMI, AND FLOW-DOWN.',
        '2. NO CAPTURE EXCLUSION AND RESERVATION OF RIGHTS.',
        '3. DISCLAIMER.',
        'OR OTHER DEALINGS IN THE WORK.',
    ]) {
        assert.ok(license.includes(marker), `LICENSE must include ${marker}`);
    }
    assert.equal(license.includes('Copyright (c) 2026 The Shop'), false);
    assert.equal(license.includes('Apache License'), false);
});

test('license field and bundled MITNC-1.1 text are strictly validated', () => {
    assert.deepEqual(validateRelease({ packageJson: clone(pkg), root: ROOT }), []);
    for (const invalid of ['Apache-2.0', 'MIT', 'LicenseRef-MITNC-1.1', 'SEE LICENSE IN LICENSE ', '', null]) {
        const fixture = clone(pkg);
        fixture.license = invalid;
        assert.match(errorText(validateRelease({ packageJson: fixture, root: ROOT })), /license must be "SEE LICENSE IN LICENSE"/, `license ${String(invalid)} must be rejected`);
    }
    const missing = clone(pkg);
    delete missing.license;
    assert.match(errorText(validateRelease({ packageJson: missing, root: ROOT })), /license must be "SEE LICENSE IN LICENSE"/);

    const licenseText = read('LICENSE');
    const withLicenseText = text => validateRelease({
        packageJson: clone(pkg),
        root: ROOT,
        readText(file) {
            return path.resolve(file) === path.join(ROOT, 'LICENSE') ? text : read(path.relative(ROOT, file));
        },
    });
    const mutations = [
        ['upstream placeholder copyright', licenseText.replace('Copyright (c) 2026 Natsume-Anan', 'Copyright (c) 2026 The Shop')],
        ['old Apache text', 'Apache License\nVersion 2.0, January 2004\n'],
        ['missing SPDX identifier', licenseText.replace('SPDX-License-Identifier: LicenseRef-MITNC-1.1\n', '')],
        ['missing No Capture section', licenseText.replace('2. NO CAPTURE EXCLUSION AND RESERVATION OF RIGHTS.', '2. REMOVED.')],
        ['missing disclaimer', licenseText.replace('3. DISCLAIMER.', '3. REMOVED.')],
        ['truncated text', licenseText.slice(0, -100)],
    ];
    for (const [label, mutatedLicense] of mutations) {
        assert.notEqual(mutatedLicense, licenseText, `${label} mutation must change LICENSE`);
        assert.match(errorText(withLicenseText(mutatedLicense)), /LICENSE must contain the complete MITNC-1\.1 text/, `${label} must fail preflight`);
    }
});

test('Host-only package ships the allowlisted files and excludes stale Client runtime, release tools, tests, local docs, and artifacts', () => {
    for (const field of [
        'dependencies',
        'devDependencies',
        'optionalDependencies',
        'peerDependencies',
        'bundledDependencies',
        'bundleDependencies',
        'workspaces',
        'private',
    ]) {
        assert.equal(Object.hasOwn(pkg, field), false, `${field} must be absent`);
    }
    assert.deepEqual(pkg.scripts, {
        test: 'node --test',
        'release:preflight': 'node release-tools/release-preflight.mjs',
    });
    assert.deepEqual(pkg.files, [
        'index.js',
        'lib',
        'bin',
        'cordis.patch.yml',
        'locale',
        'icon.svg',
        'README.md',
        'SECURITY.md',
        'docs/readme.md',
    ]);
    assert.deepEqual(pkg.files, [...REQUIRED_PACKAGE_FILES]);
    for (const entry of pkg.files)
        assert.ok(fs.existsSync(path.join(ROOT, entry)), `allowlist target exists: ${entry}`);
    for (const forbidden of [
        'online-update',
        'online-update/client.js',
        'release-tools',
        'tests',
        'scripts',
        '.github',
        '.agents-work',
        'AGENTS.md',
        'docs/改良方案.md',
        'docs',
        'Build_artifacts',
        'BuildSrc',
        'auto-acl-0.2.0.tgz',
    ]) {
        assert.equal(pkg.files.includes(forbidden), false, `${forbidden} must not be shipped`);
    }
    assert.equal(fs.existsSync(path.join(ROOT, 'online-update')), false, 'stale online-update runtime directory is absent');
    assert.equal(fs.existsSync(path.join(ROOT, 'tests/online-update.test.mjs')), false, 'dedicated stale Client runtime test is absent');
    assert.ok(fs.statSync(path.join(ROOT, 'release-tools/release-preflight.mjs')).isFile());
    assert.equal(fs.existsSync(path.join(ROOT, '.github/workflows/publish.yml')), false, 'no release workflow is part of this delivery');
});

test('documentation records the Host-only ACL package, native Plugin Manager updates, and unverified external steps', () => {
    for (const relative of [
        'README.md',
        'SECURITY.md',
        'docs/readme.md',
        'LICENSE',
        'index.js',
        'lib/workspace-preparation.js',
        'bin/prepare-workspace.ps1',
        'bin/workspace-acl-dacl.cs',
        'bin/workspace-acl.ps1',
        'cordis.patch.yml',
        'locale/en.json',
        'locale/zh.json',
        'icon.svg',
        'release-tools/release-preflight.mjs',
        'tests/release-preflight.test.mjs',
    ]) {
        assert.ok(fs.statSync(path.join(ROOT, relative)).isFile(), `required file exists: ${relative}`);
    }

    const removedRuntimeTerms = [
        'online-update', 'client.js', 'dsh.client', './client', '惰性', 'Host + Client', 'Host+Client',
        'auto_acl_update_config', 'autoAclUpdate', 'plugins.bundle.config', 'plugins.detail.badge',
        'listBundles', 'listVersions', 'remoteAccess', 'AbortSignal', 'intervalHours',
    ];
    const packageDescription = pkg.description.toLowerCase();
    for (const claim of ['read-only', 'stable update', 'automatic update check', 'self-check'])
        assert.equal(packageDescription.includes(claim), false, `description must not claim removed behavior: ${claim}`);
    assert.match(packageDescription, /acl preparation/);
    assert.match(packageDescription, /npm/);
    assert.match(packageDescription, /dsh native plugin manager updates/);

    const readme = read('README.md');
    assert.match(readme, /状态[：:]\s*`?0\.2\.0`?/);
    assert.match(readme, /release-tools\/release-preflight\.mjs/);
    for (const marker of [
        'Host-only', 'DSH 原生 Plugin Manager', '无插件自有更新代码', '不下载、不安装、不自动更新',
        '默认隐藏预发布', '显示预发布版本', '手动更新预发布', 'file:', 'registry', 'NOT VERIFIED', '尚未发布',
    ]) {
        assert.ok(readme.includes(marker), `README records current Host-only boundary: ${marker}`);
    }
    assert.equal(readme.includes('scripts/release-preflight.mjs'), false);
    assert.equal(readme.includes('.github/workflows'), false);
    for (const removed of removedRuntimeTerms)
        assert.equal(readme.includes(removed), false, `README must not mention removed runtime: ${removed}`);
    for (const licenseMarker of ['MIT + No Capture License (MITNC-1.1)', 'LicenseRef-MITNC-1.1', 'SEE LICENSE IN LICENSE', 'source-available', '不是 OSI 批准的开源许可证', 'No Capture', 'Apache-2.0'])
        assert.ok(readme.includes(licenseMarker), `README records MITNC-1.1 license facts: ${licenseMarker}`);

    const security = read('SECURITY.md');
    assert.match(security, /`0\.2\.0`\s*（当前版本）/);
    assert.match(security, /`<= 0\.1\.1`/);
    for (const marker of ['Host-only', 'DSH 原生 Plugin Manager', 'updateBundle', 'registry', 'NPM_TOKEN', 'OIDC', 'NOT VERIFIED', '只读']) {
        assert.ok(security.includes(marker), `security policy records current boundary: ${marker}`);
    }
    assert.equal(security.includes('.github/workflows'), false);
    for (const removed of removedRuntimeTerms)
        assert.equal(security.includes(removed), false, `security policy must not mention removed runtime: ${removed}`);
    for (const oldClaim of ['自动做只读稳定版检查', '自动检查仅使用', '把检查结果、版本、时间或错误写入 Cookie'])
        assert.equal(security.includes(oldClaim), false, `security policy must not retain old current behavior: ${oldClaim}`);
    for (const licenseMarker of ['MIT + No Capture License (MITNC-1.1)', 'SEE LICENSE IN LICENSE', 'source-available', '不是 OSI 批准的开源许可证', 'Apache-2.0'])
        assert.ok(security.includes(licenseMarker), `SECURITY records MITNC-1.1 license facts: ${licenseMarker}`);

    const technical = read('docs/readme.md');
    assert.match(technical, /状态[：:]\s*`?0\.2\.0`?/);
    assert.match(technical, /Host-only/);
    assert.match(technical, /分发与手动发布/);
    for (const marker of [
        'release-tools/release-preflight.mjs', 'DSH 原生 Plugin Manager', 'updateBundle',
        '显示预发布版本', '手动更新预发布版本', 'file:', 'registry', 'NOT VERIFIED', 'v0.1.1', '尚未发布',
    ]) {
        assert.ok(technical.includes(marker), `technical documentation records current boundary: ${marker}`);
    }
    assert.equal(technical.includes('scripts/release-preflight.mjs'), false);
    assert.equal(technical.includes('.github/workflows'), false);
    assert.equal(/固定\s*14|entryCount:\s*14/.test(technical), false);
    for (const removed of removedRuntimeTerms)
        assert.equal(technical.includes(removed), false, `technical documentation must not mention removed runtime: ${removed}`);
    for (const licenseMarker of ['MIT + No Capture License (MITNC-1.1)', 'LicenseRef-MITNC-1.1', 'SEE LICENSE IN LICENSE', 'source-available', '不是 OSI 批准的开源许可证', 'Apache-2.0'])
        assert.ok(technical.includes(licenseMarker), `technical documentation records MITNC-1.1 license facts: ${licenseMarker}`);
    assert.match(readme, /不下载[^。]*不安装|不自动更新|不会下载/);
});

test('release preflight validates real files and the local script resolves its root independently of cwd', () => {
    assert.deepEqual(validateRelease({ packageJson: clone(pkg) }), []);
    assert.deepEqual(validateRelease({ packageJson: clone(pkg), tag: 'v0.2.0' }), []);
    assert.deepEqual(validateRelease(), []);

    const out = [];
    const err = [];
    const originalCwd = process.cwd();
    process.chdir(os.tmpdir());
    try {
        assert.equal(runCli(['--tag', 'v0.2.0'], { log: line => out.push(line), error: line => err.push(line) }), 0);
    } finally {
        process.chdir(originalCwd);
    }
    assert.deepEqual(out, ['Release preflight passed: auto-acl@0.2.0 (tag v0.2.0)']);
    assert.deepEqual(err, []);

    const badOut = [];
    const badErr = [];
    assert.equal(runCli(['--tag', 'v0.2.1'], { log: line => badOut.push(line), error: line => badErr.push(line) }), 1);
    assert.deepEqual(badOut, []);
    assert.match(badErr.join('\n'), /release tag "v0\.2\.1" must equal v0\.2\.0/);
});

test('every required repository and package file must be a regular file, never a directory', (t) => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-acl-preflight-'));
    t.after(() => { fs.rmSync(fixture, { recursive: true, force: true }); });
    for (const relative of REQUIRED_REPOSITORY_FILES) {
        const source = path.join(ROOT, relative);
        const destination = path.join(fixture, relative);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(source, destination);
    }
    assert.deepEqual(validateRelease({ packageJson: clone(pkg), root: fixture }), [], 'regular-file fixture mirrors the real package');
    const staleRuntimeDirectory = path.join(fixture, 'online-update');
    fs.mkdirSync(staleRuntimeDirectory);
    const staleRuntimeErrors = validateRelease({ packageJson: clone(pkg), root: fixture });
    assert.ok(staleRuntimeErrors.includes('stale legacy Client runtime path must not exist in a Host-only release: online-update.'));
    fs.rmdirSync(staleRuntimeDirectory);
    assert.deepEqual(validateRelease({ packageJson: clone(pkg), root: fixture }), []);
    for (const relative of REQUIRED_REPOSITORY_FILES) {
        const target = path.join(fixture, relative);
        const original = fs.readFileSync(target);
        fs.unlinkSync(target);
        fs.mkdirSync(target);
        const errors = validateRelease({ packageJson: clone(pkg), root: fixture });
        assert.ok(errors.includes(`required package file is missing or is not a regular file: ${relative}.`), `directory substituted for ${relative} must be rejected`);
        fs.rmdirSync(target);
        fs.writeFileSync(target, original);
    }
    assert.deepEqual(validateRelease({ packageJson: clone(pkg), root: fixture }), []);
});

test('preflight reports metadata, wiring, allowlist, tag, and required-file failures', () => {
    assert.match(errorText(mutated(fixture => { fixture.private = true; })), /private must be removed/);
    assert.match(errorText(mutated(fixture => { fixture.private = false; })), /private must be removed/);
    assert.match(errorText(mutated(fixture => { delete fixture.license; })), /license must be "SEE LICENSE IN LICENSE"/);
    assert.match(errorText(mutated(fixture => { fixture.repository.url = 'https://example.invalid/repo.git'; })), /repository must point/);
    assert.match(errorText(mutated(fixture => { fixture.homepage = 'https://example.invalid/'; })), /homepage must point/);
    assert.match(errorText(mutated(fixture => { fixture.bugs.url = 'https://example.invalid/'; })), /bugs\.url must point/);
    assert.match(errorText(mutated(fixture => { fixture.author = 'someone-else'; })), /author must be "Natsume-Anan"/);
    assert.match(errorText(mutated(fixture => { fixture.publishConfig.access = 'restricted'; })), /publishConfig/);
    assert.match(errorText(mutated(fixture => { delete fixture.keywords; })), /keywords must be unique/);
    assert.match(errorText(mutated(fixture => { fixture.version = '0.2'; })), /valid semver/);
    assert.match(errorText(mutated(fixture => { fixture.type = 'commonjs'; })), /type must be "module"/);
    assert.match(errorText(mutated(fixture => { fixture.main = './other.js'; })), /main must be "\.\/index\.js"/);
    assert.match(errorText(mutated(fixture => { delete fixture.exports['./icon']; })), /exports must be exactly the Host-only allowlist/);
    assert.match(errorText(mutated(fixture => { fixture.exports['./other'] = './other.js'; })), /exports must be exactly the Host-only allowlist/);
    assert.match(errorText(mutated(fixture => { fixture.os = ['linux', 'win32']; })), /os must be exactly/);
    assert.match(errorText(mutated(fixture => { fixture.engines.dsh = '^0.1.0'; })), /engines\.dsh/);
    assert.match(errorText(mutated(fixture => { fixture.dsh.bundle.patch = './missing.yml'; })), /dsh must contain only bundle\.patch/);
    assert.match(errorText(mutated(fixture => { fixture.dsh.extra = {}; })), /dsh must contain only bundle\.patch/);
    assert.match(errorText(mutated(fixture => { fixture.dsh.bundle.extra = true; })), /dsh must contain only bundle\.patch/);
    assert.match(errorText(mutated(fixture => { delete fixture.dsh; })), /dsh must contain only bundle\.patch/);

    assert.match(errorText(mutated(fixture => { fixture.dependencies = {}; })), /dependencies is not allowed/);
    assert.match(errorText(mutated(fixture => { fixture.devDependencies = { test: '1.0.0' }; })), /devDependencies is not allowed/);
    assert.match(errorText(mutated(fixture => { fixture.optionalDependencies = {}; })), /optionalDependencies is not allowed/);
    assert.match(errorText(mutated(fixture => { fixture.peerDependencies = {}; })), /peerDependencies is not allowed/);
    assert.match(errorText(mutated(fixture => { fixture.workspaces = []; })), /workspaces is not allowed/);
    assert.match(errorText(mutated(fixture => { fixture.scripts.postinstall = 'node install.js'; })), /disallowed script "postinstall"/);
    assert.match(errorText(mutated(fixture => { fixture.scripts.prepack = 'npm test'; })), /disallowed script "prepack"/);
    assert.match(errorText(mutated(fixture => { fixture.scripts.publish = 'npm publish'; })), /disallowed script "publish"/);
    assert.match(errorText(mutated(fixture => { fixture.scripts['release:preflight'] = 'node scripts/release-preflight.mjs'; })), /scripts\.release:preflight must be/);
    assert.match(errorText(mutated(fixture => { delete fixture.scripts.test; })), /scripts\.test must be/);

    const tagError = errorText(validateRelease({ packageJson: clone(pkg), tag: 'v0.2.1' }));
    assert.match(tagError, /release tag "v0\.2\.1" must equal v0\.2\.0/);

    const forbiddenFiles = errorText(mutated(fixture => {
        fixture.files.push('online-update');
        fixture.files.push('online-update/client.js');
        fixture.files.push('release-tools');
        fixture.files.push('release-tools/release-preflight.mjs');
        fixture.files.push('tests/online-update.test.mjs');
        fixture.files.push('scripts');
        fixture.files.push('.github/workflows');
        fixture.files.push('.agents-work');
        fixture.files.push('AGENTS.md');
        fixture.files.push('docs/改良方案.md');
        fixture.files.push('Build_artifacts');
        fixture.files.push('auto-acl-0.2.0.tgz');
    }));
    assert.match(forbiddenFiles, /files must be exactly the package allowlist/);
    for (const entry of ['online-update', 'online-update/client.js', 'release-tools', 'release-tools/release-preflight.mjs', 'tests/online-update.test.mjs', '.github/workflows', '.agents-work', 'AGENTS.md', 'docs/改良方案.md', 'Build_artifacts', 'auto-acl-0.2.0.tgz'])
        assert.ok(forbiddenFiles.includes(`files contains forbidden non-package path "${entry}"`), `forbidden path reported: ${entry}`);

    const missingDocs = errorText(mutated(fixture => {
        fixture.files = fixture.files.filter(entry => entry !== 'SECURITY.md' && entry !== 'docs/readme.md');
    }));
    assert.match(missingDocs, /files must be exactly the package allowlist/);

    const missingRuntime = errorText(validateRelease({
        packageJson: clone(pkg),
        fileExists: file => !file.endsWith(`${path.sep}workspace-preparation.js`),
        readText: file => read(path.relative(ROOT, file)),
    }));
    assert.match(missingRuntime, /required package file is missing or is not a regular file: lib[\\/]workspace-preparation\.js/);

    const futureVersion = clone(pkg);
    futureVersion.version = '0.2.1';
    const staleDocs = errorText(validateRelease({ packageJson: futureVersion }));
    for (const relative of ['README.md', 'SECURITY.md', 'docs/readme.md'])
        assert.ok(staleDocs.includes(`${relative} must state the current version 0.2.1`), `${relative} stale-version failure is reported`);

    assert.deepEqual(validateRelease({ packageJson: null }), ['package.json must contain a JSON object.']);
});

test('preflight rejects stale Client exports, dsh.client variants, and legacy runtime paths as negative guards', () => {
    for (const staleExport of ['./online-update/client.js', './other/client.js', {}]) {
        const fixture = clone(pkg);
        fixture.exports['./client'] = staleExport;
        const errors = errorText(validateRelease({ packageJson: fixture }));
        assert.match(errors, /exports must be exactly the Host-only allowlist/, `non-Host export ${JSON.stringify(staleExport)} must fail`);
        assert.match(errors, /exports\["\.\/client"\] is forbidden: this is a Host-only package with no Client runtime/, `stale ./client export ${JSON.stringify(staleExport)} must be named`);
    }

    const clientVariants = [
        ['legacy full shape', { platform: 'web', immediately: true, inject: ['@deepseek-ai/dsh-client-ui-plugin-manager'] }],
        ['empty object', {}],
        ['arbitrary object', { platform: 'host' }],
        ['null', null],
        ['string', 'web'],
        ['array', []],
        ['undefined own key', undefined],
    ];
    for (const [label, value] of clientVariants) {
        const fixture = clone(pkg);
        fixture.dsh.client = value;
        const errors = errorText(validateRelease({ packageJson: fixture }));
        assert.match(errors, /dsh must contain only bundle\.patch "\.\/cordis\.patch\.yml"; dsh\.client and any other Client wiring are forbidden in this Host-only package/, `dsh.client variant ${label} must be rejected`);
    }
    for (const mutate of [
        fixture => { fixture.dsh = { client: { platform: 'web' } }; },
        fixture => { fixture.dsh.client = { platform: 'web' }; delete fixture.dsh.bundle; },
        fixture => { fixture.dsh.bundle.client = { platform: 'web' }; },
    ]) {
        const fixture = clone(pkg);
        mutate(fixture);
        assert.match(errorText(validateRelease({ packageJson: fixture })), /dsh must contain only bundle\.patch/);
    }

    for (const staleEntry of ['online-update', 'online-update/client.js', 'online-update/nested/file.js']) {
        const fixture = clone(pkg);
        fixture.files.push(staleEntry);
        const errors = errorText(validateRelease({ packageJson: fixture }));
        assert.match(errors, /files must be exactly the package allowlist/);
        assert.match(errors, /files must not contain online-update or any path below it; this package is Host-only/);
        assert.ok(errors.includes(`files contains forbidden non-package path "${staleEntry}"`), `stale runtime file entry ${staleEntry} must be reported`);
    }
    const withRuntimeDir = validateRelease({
        packageJson: clone(pkg),
        pathExists: file => file.endsWith(`${path.sep}online-update`),
        readText: file => read(path.relative(ROOT, file)),
    });
    assert.ok(withRuntimeDir.includes('stale legacy Client runtime path must not exist in a Host-only release: online-update.'));
});

test('CLI argument parsing handles both tag forms and rejects missing, duplicate, and unknown arguments', () => {
    assert.deepEqual(parseCliArgs(['--tag', 'v0.2.0']), { tag: 'v0.2.0', errors: [] });
    assert.deepEqual(parseCliArgs(['--tag=v0.2.0']), { tag: 'v0.2.0', errors: [] });
    assert.deepEqual(parseCliArgs([]), { tag: undefined, errors: [] });
    assert.match(parseCliArgs(['--tag']).errors.join('\n'), /--tag requires a value/);
    assert.match(parseCliArgs(['--tag=']).errors.join('\n'), /--tag requires a value/);
    assert.match(parseCliArgs(['--tag', '--other']).errors.join('\n'), /--tag requires a value/);
    assert.match(parseCliArgs(['--unknown']).errors.join('\n'), /Unknown argument: --unknown/);
    assert.match(parseCliArgs(['--tag', 'v0.2.0', '--tag', 'v0.2.0']).errors.join('\n'), /only once/);

    const out = [];
    const err = [];
    assert.equal(runCli(['--unknown'], { log: line => out.push(line), error: line => err.push(line) }), 1);
    assert.equal(out.length, 0);
    assert.match(err.join('\n'), /Unknown argument: --unknown/);
    assert.equal(runCli(['--tag=v0.2.0'], { log: line => out.push(line), error: line => err.push(line) }), 0);
    assert.match(out.at(-1), /Release preflight passed: auto-acl@0\.2\.0 \(tag v0\.2\.0\)/);
});

function lexJavaScript(source) {
    const tokens = [];
    const identifierStart = character => /[A-Za-z_$]/.test(character);
    const identifierPart = character => /[A-Za-z0-9_$]/.test(character);
    let index = 0;

    function readTemplate() {
        let value = '';
        while (index < source.length) {
            const current = source[index++];
            if (current === '\\') {
                value += source[index++] ?? '';
                continue;
            }
            if (current === '`') {
                tokens.push({ type: 'template', value });
                return;
            }
            if (current === '$' && source[index] === '{') {
                tokens.push({ type: 'template', value });
                value = '';
                index += 1;
                tokens.push({ type: 'punctuator', value: '${' });
                scan(true);
                tokens.push({ type: 'punctuator', value: '}' });
                continue;
            }
            value += current;
        }
        tokens.push({ type: 'template', value });
    }

    function scan(stopAtTemplateBrace) {
        let braceDepth = 0;
        while (index < source.length) {
            const character = source[index];
            const next = source[index + 1];
            if (character === '/' && next === '/') {
                index += 2;
                while (index < source.length && source[index] !== '\n' && source[index] !== '\r')
                    index += 1;
                continue;
            }
            if (character === '/' && next === '*') {
                index += 2;
                while (index < source.length && !(source[index] === '*' && source[index + 1] === '/'))
                    index += 1;
                index = Math.min(source.length, index + 2);
                continue;
            }
            if (character === '\'' || character === '"') {
                const quote = character;
                let value = '';
                index += 1;
                while (index < source.length) {
                    const current = source[index++];
                    if (current === '\\') {
                        const escaped = source[index++];
                        const escapes = { n: '\n', r: '\r', t: '\t', '\\': '\\', '\'': '\'', '"': '"', '`': '`' };
                        value += Object.hasOwn(escapes, escaped) ? escapes[escaped] : escaped;
                    } else if (current === quote || current === '\n' || current === '\r') {
                        break;
                    } else {
                        value += current;
                    }
                }
                tokens.push({ type: 'string', value });
                continue;
            }
            if (character === '`') {
                index += 1;
                readTemplate();
                continue;
            }
            if (identifierStart(character)) {
                const start = index;
                index += 1;
                while (index < source.length && identifierPart(source[index]))
                    index += 1;
                tokens.push({ type: 'identifier', value: source.slice(start, index) });
                continue;
            }
            if (character === '{') {
                braceDepth += 1;
            } else if (character === '}') {
                if (stopAtTemplateBrace && braceDepth === 0) {
                    index += 1;
                    return;
                }
                if (braceDepth > 0)
                    braceDepth -= 1;
            }
            if (!/\s/.test(character))
                tokens.push({ type: 'punctuator', value: character });
            index += 1;
        }
    }

    scan(false);
    return tokens;
}

function parsedStaticImports(tokens) {
    const imports = [];
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (token.type !== 'identifier' || token.value !== 'import')
            continue;
        const next = tokens[index + 1];
        if (next && next.type === 'punctuator' && next.value === '.') {
            assert.equal(tokens[index + 2]?.value, 'meta', 'only import.meta is allowed after import');
            continue;
        }
        assert.notEqual(next?.value, '(', 'dynamic import() is forbidden in the read-only preflight');
        if (next?.type === 'string') {
            imports.push({ module: next.value, clause: [] });
            index += 1;
            continue;
        }
        const clause = [];
        let cursor = index + 1;
        let found = false;
        while (cursor < tokens.length) {
            const current = tokens[cursor];
            if (current.type === 'identifier' && current.value === 'from') {
                const moduleToken = tokens[cursor + 1];
                assert.equal(moduleToken?.type, 'string', 'static import must end in a string module specifier');
                imports.push({ module: moduleToken.value, clause: clause.map(entry => entry.value) });
                index = cursor + 1;
                found = true;
                break;
            }
            clause.push(current);
            cursor += 1;
        }
        assert.equal(found, true, 'unterminated static import');
    }
    return imports;
}

test('preflight is statically and at runtime read-only, zero-dependency, and independent of workflows or credentials', () => {
    const source = read('release-tools/release-preflight.mjs');
    const tokens = lexJavaScript(source);
    const imports = parsedStaticImports(tokens);
    assert.deepEqual(imports.map(entry => entry.module), ['node:fs', 'node:path', 'node:url']);
    assert.deepEqual(imports[0].clause, ['fs'], 'node:fs exposes only the default namespace binding, not named write helpers');
    assert.deepEqual(imports[1].clause, ['path']);
    assert.deepEqual(imports[2].clause, ['{', 'fileURLToPath', ',', 'pathToFileURL', '}']);
    for (const [index, token] of tokens.entries()) {
        if (token.type === 'identifier' && token.value === 'export')
            assert.ok(['const', 'function'].includes(tokens[index + 1]?.value), 'only local const/function declarations may be exported; re-exports could load other modules');
    }
    assert.equal(tokens.some(token => token.type === 'identifier' && ['require', 'createRequire', 'eval', 'Function', 'globalThis', 'module', 'Deno', 'Bun', 'importScripts'].includes(token.value)), false);
    assert.equal(tokens.some(token => token.type === 'identifier' && token.value === 'import' && tokens[tokens.indexOf(token) + 1]?.value === '('), false);

    const allowedFsMethods = ['readFileSync', 'statSync', 'existsSync'];
    const fsTokens = tokens.map((token, index) => ({ token, index })).filter(entry => entry.token.type === 'identifier' && entry.token.value === 'fs');
    assert.ok(fsTokens.length >= 3);
    for (const { index } of fsTokens) {
        if (tokens[index - 1]?.type === 'identifier' && tokens[index - 1].value === 'import')
            continue;
        assert.equal(tokens[index + 1]?.value, '.', 'fs must be used only through an explicit allowed read-only member');
        assert.ok(allowedFsMethods.includes(tokens[index + 2]?.value), `fs.${tokens[index + 2]?.value} is outside the allowlist`);
    }
    const processTokens = tokens.map((token, index) => ({ token, index })).filter(entry => entry.token.type === 'identifier' && entry.token.value === 'process');
    assert.ok(processTokens.length >= 2);
    for (const { index } of processTokens) {
        assert.equal(tokens[index + 1]?.value, '.', 'process must not be aliased or bracket-indexed');
        assert.ok(['argv', 'exitCode'].includes(tokens[index + 2]?.value), `process.${tokens[index + 2]?.value} is not allowed`);
    }
    const bannedIdentifiers = new Set([
        'writeFileSync', 'writeFile', 'appendFileSync', 'appendFile', 'mkdirSync', 'mkdir', 'rmSync', 'rm', 'rmdirSync',
        'unlinkSync', 'unlink', 'renameSync', 'rename', 'copyFileSync', 'copyFile', 'cpSync', 'openSync', 'open', 'closeSync',
        'writeSync', 'ftruncateSync', 'truncateSync', 'chmodSync', 'chownSync', 'symlinkSync', 'linkSync', 'createWriteStream',
        'readFile', 'child_process', 'exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork', 'http', 'https',
        'net', 'tls', 'dgram', 'worker_threads', 'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'process.binding',
    ]);
    for (const token of tokens) {
        if (token.type === 'identifier')
            assert.equal(bannedIdentifiers.has(token.value), false, `forbidden identifier ${token.value}`);
    }
    const stringTokens = tokens.filter(token => token.type === 'string' || token.type === 'template');
    assert.equal(stringTokens.some(token => /publish\.yml|workflows\//.test(token.value)), false);
    assert.equal(stringTokens.filter(token => token.value.startsWith('node:')).length, 3, 'only the three static imports may name node: modules');
    assert.match(source, /path\.resolve\(path\.dirname\(fileURLToPath\(import\.meta\.url\)\), '\.\.'\)/);
    assert.equal(tokens.some(token => token.type === 'identifier' && token.value === 'cwd'), false, 'preflight root never depends on process.cwd()');

    const touched = [];
    const original = new Map();
    for (const method of [...allowedFsMethods, ...['writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'renameSync', 'copyFileSync', 'cpSync', 'openSync', 'writeSync', 'chmodSync', 'truncateSync', 'createWriteStream', 'symlinkSync', 'linkSync']]) {
        if (typeof fs[method] !== 'function')
            continue;
        original.set(method, fs[method]);
        if (allowedFsMethods.includes(method)) {
            fs[method] = (...args) => {
                touched.push(method);
                return original.get(method).apply(fs, args);
            };
        } else {
            fs[method] = () => {
                touched.push(`forbidden:${method}`);
                throw new Error(`read-only violation: fs.${method}`);
            };
        }
    }
    try {
        assert.deepEqual(validateRelease({ packageJson: clone(pkg), root: ROOT }), []);
    } finally {
        for (const [method, implementation] of original)
            fs[method] = implementation;
    }
    assert.ok(touched.includes('readFileSync'));
    assert.ok(touched.includes('statSync'));
    assert.deepEqual([...new Set(touched)].sort(), ['readFileSync', 'statSync'], 'only regular-file stat and text reads occur at runtime');
});
