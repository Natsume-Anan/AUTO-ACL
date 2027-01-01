import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const REQUIRED_PACKAGE_FILES = Object.freeze([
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

export const REQUIRED_KEYWORDS = Object.freeze(['dsh', 'deepseek-harness', 'dsh-plugin', 'windows', 'acl', 'sandbox']);

const EXPECTED_EXPORTS = Object.freeze({
    '.': './index.js',
    './locale/*.json': './locale/*.json',
    './icon': './icon.svg',
    './package.json': './package.json',
});
const EXPECTED_SCRIPTS = Object.freeze({
    test: 'node --test',
    'release:preflight': 'node release-tools/release-preflight.mjs',
});
const EXPECTED_LICENSE_FIELD = 'SEE LICENSE IN LICENSE';
const MITNC_LICENSE_MARKERS = Object.freeze([
    'MIT + No Capture License (MITNC-1.1)',
    'SPDX-License-Identifier: LicenseRef-MITNC-1.1',
    'Source-Available License (Not OSI Open Source)',
    'Copyright (c) 2026 Natsume-Anan',
    '1. NOTICE, CMI, AND FLOW-DOWN.',
    '2. NO CAPTURE EXCLUSION AND RESERVATION OF RIGHTS.',
    '3. DISCLAIMER.',
    'OR OTHER DEALINGS IN THE WORK.',
]);
const UPSTREAM_MITNC_COPYRIGHT = 'Copyright (c) 2026 The Shop';
const FORBIDDEN_DEPENDENCY_FIELDS = Object.freeze([
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
    'bundledDependencies',
    'bundleDependencies',
    'workspaces',
]);
export const REQUIRED_REPOSITORY_FILES = Object.freeze([
    'package.json',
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
]);
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameArray(actual, expected) {
    return Array.isArray(actual) && actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

function hasExactKeys(value, expected) {
    return isObject(value) && sameArray(Object.keys(value).sort(), [...expected].sort());
}

function isRegularFile(file) {
    try {
        return fs.statSync(file).isFile();
    } catch (_) {
        return false;
    }
}

function pathPresent(file) {
    try {
        fs.statSync(file);
        return true;
    } catch (_) {
        return false;
    }
}

function sameExports(actual) {
    if (!isObject(actual))
        return false;
    const actualKeys = Object.keys(actual).sort();
    const expectedKeys = Object.keys(EXPECTED_EXPORTS).sort();
    return sameArray(actualKeys, expectedKeys) && expectedKeys.every(key => actual[key] === EXPECTED_EXPORTS[key]);
}

function isForbiddenFileEntry(entry) {
    if (typeof entry !== 'string')
        return false;
    if (entry.endsWith('.tgz') || entry === 'AGENTS.md' || entry === 'docs/改良方案.md' || entry === '改良方案.md' || entry === 'docs')
        return true;
    return ['online-update', 'tests', 'scripts', 'release-tools', '.github', '.agents-work', 'Build_artifacts', 'BuildSrc'].some(prefix => entry === prefix || entry.startsWith(`${prefix}/`))
        || (entry.startsWith('docs/') && entry !== 'docs/readme.md');
}

function currentVersionMention(file, text, version) {
    const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (file === 'SECURITY.md')
        return new RegExp('`?' + escaped + '`?\\s*（当前版本）').test(text);
    return new RegExp('状态\\s*[：:]\\s*`?' + escaped + '`?').test(text);
}

/** Parse the optional `--tag <tag>` / `--tag=<tag>` selector without touching the environment or network. */
export function parseCliArgs(args = []) {
    const errors = [];
    let tag;
    let seenTag = false;
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        let value;
        if (arg === '--tag') {
            if (index + 1 >= args.length || args[index + 1].startsWith('-')) {
                errors.push('--tag requires a value such as --tag v0.2.0.');
                continue;
            }
            value = args[++index];
        } else if (arg.startsWith('--tag=')) {
            value = arg.slice('--tag='.length);
            if (!value) {
                errors.push('--tag requires a value such as --tag=v0.2.0.');
                continue;
            }
        } else {
            errors.push(`Unknown argument: ${arg}`);
            continue;
        }
        if (seenTag) {
            errors.push('--tag may be supplied only once.');
            continue;
        }
        seenTag = true;
        tag = value;
    }
    return { tag, errors };
}

/** Read only the local package manifest. */
export function readPackageJson(root = REPOSITORY_ROOT, readText = file => fs.readFileSync(file, 'utf8')) {
    return JSON.parse(readText(path.join(root, 'package.json')));
}

/** Pure local release checks over a package fixture and optional filesystem hooks. */
export function validateRelease({
    packageJson,
    root = REPOSITORY_ROOT,
    tag,
    fileExists = isRegularFile,
    pathExists = pathPresent,
    readText = file => fs.readFileSync(file, 'utf8'),
} = {}) {
    const errors = [];
    let pkg = packageJson;
    if (pkg === undefined) {
        try {
            pkg = readPackageJson(root, readText);
        } catch (error) {
            return [`package.json could not be read or parsed: ${error.message}`];
        }
    }
    if (!isObject(pkg))
        return ['package.json must contain a JSON object.'];

    if (pkg.name !== 'auto-acl')
        errors.push('name must be "auto-acl".');
    const semverValid = typeof pkg.version === 'string' && SEMVER.test(pkg.version);
    if (!semverValid)
        errors.push('version must be a valid semver string.');
    if (Object.hasOwn(pkg, 'private'))
        errors.push('private must be removed for a public registry package.');
    if (typeof pkg.description !== 'string' || !pkg.description.trim())
        errors.push('description must be a non-empty string.');
    if (pkg.license !== EXPECTED_LICENSE_FIELD)
        errors.push(`license must be "${EXPECTED_LICENSE_FIELD}" to ship the bundled MITNC-1.1 LICENSE.`);
    if (pkg.author !== 'Natsume-Anan')
        errors.push('author must be "Natsume-Anan".');
    if (!isObject(pkg.repository) || pkg.repository.type !== 'git' || pkg.repository.url !== 'git+https://github.com/Natsume-Anan/AUTO-ACL.git')
        errors.push('repository must point to git+https://github.com/Natsume-Anan/AUTO-ACL.git.');
    if (pkg.homepage !== 'https://github.com/Natsume-Anan/AUTO-ACL#readme')
        errors.push('homepage must point to https://github.com/Natsume-Anan/AUTO-ACL#readme.');
    if (!isObject(pkg.bugs) || pkg.bugs.url !== 'https://github.com/Natsume-Anan/AUTO-ACL/issues')
        errors.push('bugs.url must point to https://github.com/Natsume-Anan/AUTO-ACL/issues.');
    if (!Array.isArray(pkg.keywords) || pkg.keywords.some(keyword => typeof keyword !== 'string' || !keyword.trim()) || new Set(pkg.keywords).size !== pkg.keywords.length || REQUIRED_KEYWORDS.some(keyword => !pkg.keywords.includes(keyword)))
        errors.push(`keywords must be unique non-empty strings including ${REQUIRED_KEYWORDS.join(', ')}.`);
    if (!hasExactKeys(pkg.publishConfig, ['registry', 'access']) || pkg.publishConfig.registry !== 'https://registry.npmjs.org/' || pkg.publishConfig.access !== 'public')
        errors.push('publishConfig must contain only registry "https://registry.npmjs.org/" and access "public"; extra keys and other values are not allowed.');

    if (pkg.type !== 'module')
        errors.push('type must be "module".');
    if (pkg.main !== './index.js')
        errors.push('main must be "./index.js".');
    if (!sameExports(pkg.exports))
        errors.push('exports must be exactly the Host-only allowlist: ".", "./locale/*.json", "./icon", and "./package.json".');
    if (isObject(pkg.exports) && Object.hasOwn(pkg.exports, './client'))
        errors.push('exports["./client"] is forbidden: this is a Host-only package with no Client runtime.');
    if (!sameArray(pkg.os, ['win32']))
        errors.push('os must be exactly ["win32"].');
    if (!isObject(pkg.engines) || pkg.engines.dsh !== '^0.3.0-rc.4')
        errors.push('engines.dsh must be "^0.3.0-rc.4".');
    if (!isObject(pkg.dsh) || !hasExactKeys(pkg.dsh, ['bundle']) || !isObject(pkg.dsh.bundle) || !hasExactKeys(pkg.dsh.bundle, ['patch']) || pkg.dsh.bundle.patch !== './cordis.patch.yml')
        errors.push('dsh must contain only bundle.patch "./cordis.patch.yml"; dsh.client and any other Client wiring are forbidden in this Host-only package.');

    for (const field of FORBIDDEN_DEPENDENCY_FIELDS) {
        if (Object.hasOwn(pkg, field))
            errors.push(`${field} is not allowed in the zero-dependency package.`);
    }

    if (!isObject(pkg.scripts)) {
        errors.push('scripts must contain only test and release:preflight.');
    } else {
        for (const [name, command] of Object.entries(EXPECTED_SCRIPTS)) {
            if (pkg.scripts[name] !== command)
                errors.push(`scripts.${name} must be "${command}".`);
        }
        for (const name of Object.keys(pkg.scripts)) {
            if (!Object.hasOwn(EXPECTED_SCRIPTS, name))
                errors.push(`scripts contains disallowed script "${name}".`);
        }
    }

    if (!sameArray(pkg.files, REQUIRED_PACKAGE_FILES)) {
        errors.push(`files must be exactly the package allowlist: ${REQUIRED_PACKAGE_FILES.join(', ')}.`);
        if (Array.isArray(pkg.files)) {
            for (const entry of pkg.files) {
                if (isForbiddenFileEntry(entry))
                    errors.push(`files contains forbidden non-package path "${entry}".`);
            }
        }
    }
    if (!Array.isArray(pkg.files) || pkg.files.some(entry => typeof entry === 'string' && (entry === 'online-update' || entry.startsWith('online-update/'))))
        errors.push('files must not contain online-update or any path below it; this package is Host-only.');
    if (pathExists(path.join(root, 'online-update')))
        errors.push('stale legacy Client runtime path must not exist in a Host-only release: online-update.');

    if (tag !== undefined) {
        const expectedTag = semverValid ? `v${pkg.version}` : undefined;
        if (typeof tag !== 'string' || tag !== expectedTag)
            errors.push(`release tag "${String(tag)}" must equal v${String(pkg.version)}.`);
    }

    for (const relative of REQUIRED_REPOSITORY_FILES) {
        if (!fileExists(path.join(root, relative)))
            errors.push(`required package file is missing or is not a regular file: ${relative}.`);
    }

    if (semverValid) {
        for (const relative of ['README.md', 'SECURITY.md', 'docs/readme.md']) {
            const absolute = path.join(root, relative);
            if (!fileExists(absolute))
                continue;
            let text;
            try {
                text = readText(absolute);
            } catch (error) {
                errors.push(`${relative} could not be read: ${error.message}.`);
                continue;
            }
            if (!currentVersionMention(relative, text, pkg.version))
                errors.push(`${relative} must state the current version ${pkg.version}.`);
        }
        const licensePath = path.join(root, 'LICENSE');
        if (fileExists(licensePath)) {
            try {
                const license = readText(licensePath);
                if (license.includes(UPSTREAM_MITNC_COPYRIGHT) || !MITNC_LICENSE_MARKERS.every(marker => license.includes(marker)))
                    errors.push('LICENSE must contain the complete MITNC-1.1 text with Copyright (c) 2026 Natsume-Anan (upstream placeholder copyright is not allowed).');
            } catch (error) {
                errors.push(`LICENSE could not be read: ${error.message}.`);
            }
        }
    }

    return errors;
}

export function runCli(argv = process.argv.slice(2), { root = REPOSITORY_ROOT, log = console.log, error = console.error } = {}) {
    const { tag, errors: argErrors } = parseCliArgs(argv);
    let pkg;
    try {
        pkg = readPackageJson(root);
    } catch (readError) {
        error(`Release preflight failed:\n- package.json could not be read or parsed: ${readError.message}`);
        return 1;
    }
    const errors = [...argErrors, ...validateRelease({ packageJson: pkg, root, tag })];
    if (errors.length) {
        error('Release preflight failed:');
        for (const failure of errors)
            error(`- ${failure}`);
        return 1;
    }
    log(`Release preflight passed: ${pkg.name}@${pkg.version}${tag === undefined ? '' : ` (tag ${tag})`}`);
    return 0;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url)
    process.exitCode = runCli();
