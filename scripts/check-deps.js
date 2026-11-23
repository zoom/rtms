/**
 * check-deps.js - Fetch the Zoom RTMS C++ SDK for the current platform.
 *
 * Downloads a PINNED release of zoom/rtms-sdk-cpp (see "rtmsSdk" in
 * package.json) and installs it into lib/<platform>-<arch>/:
 *   lib/<platform>-<arch>/            library files (.so / .dylib / .framework)
 *   lib/<platform>-<arch>/include/    headers (h/ from the release archive)
 *   lib/<platform>-<arch>/SDK_RELEASE stamp: the release tag that is installed
 *
 * Headers are per-platform because Linux and macOS may ship different SDK
 * releases whose headers are not ABI-compatible. CMake refuses to build when
 * headers and library come from different releases.
 *
 * Usage:
 *   node scripts/check-deps.js            # install if missing or pin changed
 *   node scripts/check-deps.js --force    # always re-download the pinned release
 *
 * Overrides:
 *   RTMS_SDK_RELEASE=<tag>   use this release tag instead of the pin
 *   RTMS_SDK_RELEASE=latest  use the newest non-prerelease for the platform
 *
 * A manually installed SDK (files present, no SDK_RELEASE stamp) is never
 * overwritten without --force.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import https from 'https';

const PREFIX = 'Dependencies';
const SDK_REPO = 'zoom/rtms-sdk-cpp';
const STAMP_FILE = 'SDK_RELEASE';

function log(...args) { console.log(`[RTMS ${PREFIX}]`, ...args); }
function ok(...args) { console.log(`[RTMS ${PREFIX} Success]`, ...args); }
function warn(...args) { console.warn(`[RTMS ${PREFIX} Warning]`, ...args); }

// Utility: Get project root directory
function getProjectRoot() {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);
  return path.join(__dirname, '..');
}

// Platform detection and mapping
function detectPlatform() {
  const platform = os.platform();
  const arch = os.arch();

  if (platform === 'darwin') {
    return { rtmsPlatform: 'darwin', rtmsArch: arch === 'arm64' ? 'arm64' : 'x64', tagPrefix: 'macos' };
  }
  if (platform === 'linux') {
    return { rtmsPlatform: 'linux', rtmsArch: (arch === 'arm64' || arch === 'aarch64') ? 'arm64' : 'x64', tagPrefix: 'linux' };
  }
  throw new Error(`Unsupported platform: ${platform}`);
}

/**
 * Read the pinned SDK release for this platform from package.json "rtmsSdk".
 * Accepts either "<tag>" or { "release": "<tag>", "sha256": "<hex>" }.
 */
function getPinnedRelease(rtmsPlatform) {
  const override = process.env.RTMS_SDK_RELEASE;
  if (override) {
    return { release: override, sha256: null, source: 'RTMS_SDK_RELEASE' };
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(getProjectRoot(), 'package.json'), 'utf8'));
    const pin = pkg.rtmsSdk && pkg.rtmsSdk[rtmsPlatform];
    if (typeof pin === 'string') return { release: pin, sha256: null, source: 'package.json' };
    if (pin && typeof pin === 'object' && pin.release) {
      return { release: pin.release, sha256: pin.sha256 || null, source: 'package.json' };
    }
  } catch (err) {
    warn(`Could not read SDK pin from package.json: ${err.message}`);
  }
  warn(`No SDK pin for ${rtmsPlatform} in package.json "rtmsSdk"; falling back to the latest release`);
  return { release: 'latest', sha256: null, source: 'fallback' };
}

// Simple fetch implementation using https module
function httpsGet(url) {
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': 'rtms-build-script', Accept: 'application/vnd.github+json' };
    // Use GitHub token if available (for CI/CD to avoid rate limits)
    if (process.env.GITHUB_TOKEN) {
      headers['Authorization'] = `Bearer ${process.env.GITHUB_TOKEN}`;
    }
    https.get(url, { headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(data);
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${res.statusMessage} (${url})`));
        }
      });
    }).on('error', reject);
  });
}

// Download binary file using https module with redirect handling
function httpsDownload(url, filePath, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    const cleanup = () => { try { fs.unlinkSync(filePath); } catch { /* ignore */ } };

    function doDownload(downloadUrl, redirectCount) {
      if (redirectCount > maxRedirects) {
        reject(new Error('Too many redirects'));
        return;
      }
      https.get(downloadUrl, { headers: { 'User-Agent': 'rtms-build-script' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          doDownload(res.headers.location, redirectCount + 1);
          return;
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const file = fs.createWriteStream(filePath);
          res.pipe(file);
          file.on('finish', () => file.close(resolve));
          file.on('error', (err) => { cleanup(); reject(err); });
        } else {
          res.resume();
          cleanup();
          reject(new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`));
        }
      }).on('error', (err) => { cleanup(); reject(err); });
    }

    doDownload(url, 0);
  });
}

// Fetch a specific release by tag (works for prereleases too)
async function fetchReleaseByTag(tag) {
  log(`Fetching pinned release ${tag} from ${SDK_REPO}...`);
  const data = await httpsGet(`https://api.github.com/repos/${SDK_REPO}/releases/tags/${encodeURIComponent(tag)}`);
  const release = JSON.parse(data);
  log(`Found release: ${release.tag_name} (published: ${release.published_at}${release.prerelease ? ', prerelease' : ''})`);
  return release;
}

// Fetch latest non-prerelease release for platform
async function fetchLatestRelease(tagPrefix) {
  log(`Fetching latest ${tagPrefix} release from ${SDK_REPO}...`);
  const data = await httpsGet(`https://api.github.com/repos/${SDK_REPO}/releases`);
  const releases = JSON.parse(data)
    .filter(release => release.tag_name.startsWith(tagPrefix) && !release.prerelease && release.assets.length > 0)
    .sort((a, b) => new Date(b.published_at) - new Date(a.published_at));
  if (releases.length === 0) {
    throw new Error(`No ${tagPrefix} release found`);
  }
  log(`Found release: ${releases[0].tag_name} (published: ${releases[0].published_at})`);
  return releases[0];
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

// Copy directory contents recursively
function copyDirectoryContents(sourceDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const item of fs.readdirSync(sourceDir)) {
    const sourcePath = path.join(sourceDir, item);
    const destPath = path.join(destDir, item);
    if (fs.statSync(sourcePath).isDirectory()) {
      copyDirectoryContents(sourcePath, destPath);
    } else {
      fs.copyFileSync(sourcePath, destPath);
      log(`Copied: ${item}`);
    }
  }
}

// Find a file recursively
function findFileRecursively(dir, filename) {
  for (const item of fs.readdirSync(dir)) {
    const itemPath = path.join(dir, item);
    if (fs.statSync(itemPath).isDirectory()) {
      const found = findFileRecursively(itemPath, filename);
      if (found) return found;
    } else if (item === filename) {
      return itemPath;
    }
  }
  return null;
}

// Copy .dylib files and framework directories
function copyDylibsAndFrameworks(sourceDir, destDir) {
  function processDirectory(currentDir) {
    for (const item of fs.readdirSync(currentDir)) {
      const itemPath = path.join(currentDir, item);
      if (fs.statSync(itemPath).isDirectory()) {
        if (item.endsWith('.framework')) {
          log(`Copying framework: ${item}`);
          copyDirectoryContents(itemPath, path.join(destDir, item));
        } else if (item !== 'h') {
          processDirectory(itemPath);
        }
      } else if (item.endsWith('.dylib')) {
        log(`Copying dylib: ${item}`);
        fs.copyFileSync(itemPath, path.join(destDir, item));
      }
    }
  }
  processDirectory(sourceDir);
}

// Remove everything in a directory except .gitkeep
function cleanDirectory(dir) {
  if (!fs.existsSync(dir)) return;
  for (const file of fs.readdirSync(dir)) {
    if (file === '.gitkeep') continue;
    fs.rmSync(path.join(dir, file), { recursive: true, force: true });
  }
}

// Download, verify and extract a release into lib/<platform>-<arch>/
async function downloadAndExtractRelease(release, rtmsPlatform, rtmsArch, expectedSha256) {
  const projectRoot = getProjectRoot();
  const tempDir = path.join(projectRoot, 'temp_extract');
  const platformDir = path.join(projectRoot, 'lib', `${rtmsPlatform}-${rtmsArch}`);
  const includeDir = path.join(platformDir, 'include');

  try {
    const asset = release.assets[0];
    if (!asset) {
      throw new Error(`No assets found in release ${release.tag_name}`);
    }
    const assetName = path.basename(asset.name);
    log(`Downloading ${assetName}...`);

    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const tempFile = path.join(tempDir, assetName);
    await httpsDownload(asset.browser_download_url, tempFile);

    // Verify integrity: GitHub's published asset digest, plus the pinned hash if any
    const actual = sha256File(tempFile);
    const githubDigest = typeof asset.digest === 'string' && asset.digest.startsWith('sha256:')
      ? asset.digest.slice('sha256:'.length) : null;
    if (githubDigest && githubDigest !== actual) {
      throw new Error(`SHA-256 mismatch for ${assetName}: GitHub digest ${githubDigest}, downloaded ${actual}`);
    }
    if (expectedSha256 && expectedSha256.toLowerCase() !== actual) {
      throw new Error(`SHA-256 mismatch for ${assetName}: pinned ${expectedSha256}, downloaded ${actual}`);
    }
    log(`Verified ${assetName} sha256=${actual}${expectedSha256 ? ' (matches pin)' : githubDigest ? ' (matches GitHub digest)' : ' (no digest to compare)'}`);

    // Extract without a shell (asset names come from the network)
    if (assetName.endsWith('.tar.gz') || assetName.endsWith('.tgz')) {
      execFileSync('tar', ['-xzf', tempFile, '-C', tempDir], { stdio: 'inherit' });
    } else if (assetName.endsWith('.zip')) {
      execFileSync('unzip', ['-q', tempFile, '-d', tempDir], { stdio: 'inherit' });
    } else {
      throw new Error(`Unknown archive format: ${assetName}`);
    }
    fs.unlinkSync(tempFile);

    // Locate the archive root: either tempDir itself or a single subdirectory
    const tempContents = fs.readdirSync(tempDir);
    const hasHeaderDir = tempContents.includes('h') && fs.statSync(path.join(tempDir, 'h')).isDirectory();
    const hasLibFiles = tempContents.some(item => item.includes('librtmsdk') || item.endsWith('.so') || item.endsWith('.so.0'));
    let extractedDir = tempDir;
    if (!(hasHeaderDir || hasLibFiles || tempContents.length > 3)) {
      const subdirs = tempContents.filter(item =>
        fs.statSync(path.join(tempDir, item)).isDirectory() && item !== '__MACOSX');
      if (subdirs.length === 1) {
        extractedDir = path.join(tempDir, subdirs[0]);
      }
    }
    log(`Using extracted directory: ${extractedDir}`);

    // Replace the platform directory contents (keep .gitkeep)
    fs.mkdirSync(platformDir, { recursive: true });
    cleanDirectory(platformDir);

    // Headers: h/ -> lib/<platform>-<arch>/include/
    const headerSourceDir = path.join(extractedDir, 'h');
    if (!fs.existsSync(headerSourceDir)) {
      throw new Error(`No h/ directory found in ${release.tag_name} archive`);
    }
    copyDirectoryContents(headerSourceDir, includeDir);
    ok(`Headers installed to lib/${rtmsPlatform}-${rtmsArch}/include/`);

    if (rtmsPlatform === 'linux') {
      const soFile = findFileRecursively(extractedDir, 'librtmsdk.so.0');
      if (!soFile) {
        throw new Error('librtmsdk.so.0 not found in archive');
      }
      fs.copyFileSync(soFile, path.join(platformDir, 'librtmsdk.so.0'));
      ok(`Installed librtmsdk.so.0 to lib/${rtmsPlatform}-${rtmsArch}/`);
    } else if (rtmsPlatform === 'darwin') {
      copyDylibsAndFrameworks(extractedDir, platformDir);
      ok('Darwin libraries and frameworks installed');
    }

    fs.writeFileSync(path.join(platformDir, STAMP_FILE), `${release.tag_name}\n`);
    ok(`Installed ${release.tag_name} for ${rtmsPlatform}-${rtmsArch}`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function readStamp(platformDir) {
  try {
    return fs.readFileSync(path.join(platformDir, STAMP_FILE), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

function hasInstalledSDK(platformDir, rtmsPlatform) {
  const includeDir = path.join(platformDir, 'include');
  const headersOk = ['rtms_sdk.h', 'rtms_common.h'].every(h => fs.existsSync(path.join(includeDir, h)));
  const libOk = rtmsPlatform === 'linux'
    ? fs.existsSync(path.join(platformDir, 'librtmsdk.so.0'))
    : fs.existsSync(path.join(platformDir, 'librtms_sdk.dylib')) || fs.existsSync(path.join(platformDir, 'librtmsdk.dylib'));
  return headersOk && libOk;
}

// Check and fetch SDK libraries if needed
async function checkSDKLibraries(force = false) {
  try {
    const { rtmsPlatform, rtmsArch, tagPrefix } = detectPlatform();
    const platformDir = path.join(getProjectRoot(), 'lib', `${rtmsPlatform}-${rtmsArch}`);
    const pin = getPinnedRelease(rtmsPlatform);
    const installed = hasInstalledSDK(platformDir, rtmsPlatform);
    const stamp = readStamp(platformDir);

    log(`Checking SDK for ${rtmsPlatform}-${rtmsArch} (pin: ${pin.release} from ${pin.source}; installed: ${installed ? (stamp || 'manual install, no stamp') : 'none'})`);

    if (!force && installed) {
      if (!stamp) {
        warn(`lib/${rtmsPlatform}-${rtmsArch} contains a manually installed SDK (no ${STAMP_FILE} stamp); leaving it in place. Use --force to replace it with ${pin.release}.`);
        return true;
      }
      if (pin.release === 'latest' || stamp === pin.release) {
        log(`SDK ${stamp} already installed for ${rtmsPlatform}-${rtmsArch}`);
        return true;
      }
      log(`Installed SDK ${stamp} does not match pin ${pin.release}; updating...`);
    }

    const release = pin.release === 'latest'
      ? await fetchLatestRelease(tagPrefix)
      : await fetchReleaseByTag(pin.release);
    if (!release.tag_name.startsWith(tagPrefix)) {
      throw new Error(`Release ${release.tag_name} is not a ${tagPrefix} release`);
    }
    await downloadAndExtractRelease(release, rtmsPlatform, rtmsArch, pin.sha256);
    return true;
  } catch (err) {
    console.error(`[RTMS ${PREFIX} Error]`, `Failed to check/fetch SDK libraries: ${err.message}`);
    return false;
  }
}

// Main function - only checks/downloads SDK
async function checkDeps(force = false) {
  return await checkSDKLibraries(force);
}

export { checkDeps, checkSDKLibraries as checkSDKDeps };

// Main execution when run directly
if (import.meta.url === `file://${process.argv[1]}`) {
  const force = process.argv.includes('--force');
  checkDeps(force).then(result => {
    process.exit(result ? 0 : 1);
  }).catch(err => {
    console.error(`[RTMS ${PREFIX} Error]`, err.message);
    process.exit(1);
  });
}
